"""Paired, source-held-out GRU candidates for the private FORM comparison."""
import hashlib
import os
from pathlib import Path

import numpy as np
import torch
from torch import nn


ARMS = ("dsp", "wavlm", "fusion")
VERSION = "form-dsp-wavlm-gru-v1"


class FrameGRU(nn.Module):
    """Initialize the common temporal model before the arm-specific projector."""

    def __init__(self, input_width, schema):
        super().__init__()
        self.gru = nn.GRU(16, 32, batch_first=True)
        self.heads = nn.ModuleDict({key: nn.Linear(32, len(classes)) for key, classes in schema.items()})
        self.projector = nn.Sequential(nn.Linear(input_width, 48), nn.GELU(), nn.Linear(48, 16))

    def forward(self, sequence):
        _, hidden = self.gru(self.projector(sequence))
        return {key: head(hidden[-1]) for key, head in self.heads.items()}


def _state_hash(module):
    digest = hashlib.sha256()
    for key, value in sorted(module.state_dict().items()):
        digest.update(key.encode("utf-8"))
        digest.update(value.detach().cpu().contiguous().numpy().tobytes())
    return digest.hexdigest()


def _build_features(records, wavlm_features, chunk_frames):
    acoustic, speech, spans = [], [], []
    seen_units = set()
    for record in records:
        identity = record["sourceHash"], record["id"]
        if identity in seen_units or not record["chunks"]:
            raise ValueError("Duplicate record identity or record has no chunks")
        seen_units.add(identity)
        start = len(acoustic)
        for chunk in record["chunks"]:
            key = record["sourceHash"], chunk["startSample"], chunk["endSample"]
            if key[1] >= key[2] or key not in wavlm_features:
                raise ValueError("Missing or invalid WavLM chunk")
            dsp = np.asarray(chunk["x"], dtype=np.float32)
            ssl = np.asarray(wavlm_features[key], dtype=np.float32)
            if dsp.shape != (chunk_frames, 40) or ssl.shape != (chunk_frames, 768):
                raise ValueError("Unexpected DSP or WavLM shape")
            if not np.isfinite(dsp).all() or not np.isfinite(ssl).all():
                raise ValueError("Nonfinite DSP or WavLM feature")
            acoustic.append(dsp)
            speech.append(ssl)
        spans.append((start, len(acoustic)))
    return torch.from_numpy(np.stack(acoustic)), torch.from_numpy(np.stack(speech)), spans


def _normalize(features, training_chunks):
    training = features[:training_chunks]
    mean = training.mean(dim=(0, 1))
    std = training.std(dim=(0, 1), correction=0).clamp_min(0.1)
    standardized = ((features - mean) / std).clamp(-10, 10)
    return standardized, {"mean": mean, "std": std}


def _batch_plan(units, spans, seed, config):
    rng = np.random.default_rng(seed + 100)
    start, end = np.asarray([spans[index] for index in units]).T
    chosen = rng.integers(len(units), size=(config["classifierSteps"], config["batchSize"]))
    chunks = start[chosen] + rng.integers(end[chosen] - start[chosen])
    digest = hashlib.sha256()
    digest.update(chosen.astype("<i8").tobytes())
    digest.update(chunks.astype("<i8").tobytes())
    return torch.from_numpy(chosen), torch.from_numpy(chunks), digest.hexdigest()


def _target_data(train, units, eligible, schema):
    labels, weights = {}, {}
    for axis, classes in schema.items():
        if not eligible[axis]:
            continue
        indices = {value: index for index, value in enumerate(classes)}
        targets = torch.tensor(
            [indices.get(train[index]["labels"].get(axis), -1) for index in units], dtype=torch.long
        )
        counts = torch.bincount(targets[targets >= 0], minlength=len(classes))
        if (counts == 0).any():
            raise ValueError("Eligible head is missing a training class")
        labels[axis] = targets
        weights[axis] = counts.to(torch.float32).reciprocal()
    return labels, weights


def _predict(model, features, train_chunks, test, spans, eligible, schema):
    model.eval()
    with torch.inference_mode():
        logits = model(features[train_chunks:])
        probabilities = {axis: values.softmax(-1) for axis, values in logits.items()}
        rows = []
        for record, (start, end) in zip(test, spans, strict=True):
            for axis, classes in schema.items():
                truth = record["labels"].get(axis)
                if not eligible[axis] or truth is None:
                    continue
                score = probabilities[axis][start - train_chunks : end - train_chunks].mean(dim=0)
                row = dict(axis=axis, unit=record["id"], sourceHash=record["sourceHash"],
                           truth=truth, prediction=classes[int(score.argmax())])
                rows.append(row)
    return rows


def fit(train, test, eligible, schema, wavlm_features, seed, directory, config):
    """Return predictions and traces for the same fold, seed, and chunk draws."""
    train_hashes = {record["sourceHash"] for record in train}
    if not train or not test or train_hashes & {record["sourceHash"] for record in test}:
        raise ValueError("Empty fold or source leakage")
    if set(eligible) != set(schema):
        raise ValueError("Inconsistent head eligibility schema")
    for record in [*train, *test]:
        for axis, label in record["labels"].items():
            if label is not None and (axis not in schema or label not in schema[axis]):
                raise ValueError("Classification label is outside the schema")

    directory = Path(directory)
    if any((directory / f"{arm}.pt").exists() for arm in ARMS):
        raise FileExistsError("Checkpoints already exist for this fold and seed")

    torch.set_num_threads(1)
    torch.use_deterministic_algorithms(True)
    dsp, wavlm, spans = _build_features([*train, *test], wavlm_features, config["chunkFrames"])
    train_chunks = spans[len(train) - 1][1]
    dsp, dsp_norm = _normalize(dsp, train_chunks)
    wavlm, wavlm_norm = _normalize(wavlm, train_chunks)
    units = [
        index for index, record in enumerate(train)
        if any(eligible[axis] and record["labels"].get(axis) is not None for axis in schema)
    ]
    if not units:
        raise ValueError("No training units for any eligible head")
    unit_order, chunk_order, batch_hash = _batch_plan(units, spans, seed, config)
    labels, weights = _target_data(train, units, eligible, schema)

    predictions, traces = {}, {}
    paired_initialization = None
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    for arm in ARMS:
        if arm == "dsp":
            features, norm = dsp, {"dsp": dsp_norm}
        elif arm == "wavlm":
            features, norm = wavlm, {"wavlm": wavlm_norm}
        else:
            features, norm = torch.cat((dsp, wavlm), dim=-1), {"dsp": dsp_norm, "wavlm": wavlm_norm}
        torch.manual_seed(seed + 100)
        model = FrameGRU(features.shape[-1], schema)
        shared_hashes = _state_hash(model.gru), _state_hash(model.heads)
        if paired_initialization is not None and shared_hashes != paired_initialization:
            raise ValueError("Shared GRU or head initialization differs across arms")
        paired_initialization = shared_hashes
        traces[arm] = dict(
            batchHash=batch_hash, initialGruHash=shared_hashes[0], initialHeadHash=shared_hashes[1],
            initialProjectorHash=_state_hash(model.projector),
            parameters=sum(param.numel() for param in model.parameters()),
            projectorParameters=sum(param.numel() for param in model.projector.parameters()),
            trainingUnits=len(units), standardizationChunks=train_chunks, loss=[],
        )
        optimizer = torch.optim.Adam(model.parameters(), lr=config["learningRate"])
        for step, (chosen, chunks) in enumerate(zip(unit_order, chunk_order, strict=True)):
            logits = model(features[chunks])
            losses = []
            for axis, axis_labels in labels.items():
                truth = axis_labels[chosen]
                known = truth >= 0
                if known.any():
                    losses.append(nn.functional.cross_entropy(logits[axis][known], truth[known], weight=weights[axis]))
            loss = torch.stack(losses).mean()
            if not torch.isfinite(loss):
                raise ValueError("Nonfinite classification loss")
            optimizer.zero_grad()
            loss.backward()
            nn.utils.clip_grad_norm_(model.parameters(), 1.0, error_if_nonfinite=True)
            optimizer.step()
            if step == 0 or (step + 1) % 20 == 0 or step + 1 == config["classifierSteps"]:
                traces[arm]["loss"].append({"step": step + 1, "value": float(loss.detach())})

        predictions[arm] = _predict(model, features, train_chunks, test, spans[len(train):], eligible, schema)
        traces[arm]["finalProjectorHash"] = _state_hash(model.projector)
        path = directory / f"{arm}.pt"
        with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as output:
            torch.save(dict(
                version=VERSION, arm=arm, seed=seed, weights=model.state_dict(), normalization=norm,
                classes=schema, eligibleHeads=eligible, trainSourceHashes=sorted(train_hashes),
                config=config, inputWidth=features.shape[-1], projectorWidths=(48, 16), gruWidth=32,
                normalizationStdFloor=0.1, normalizationClip=10, trace=traces[arm],
                promotion="private offline candidate only",
            ), output)

    return predictions, traces
