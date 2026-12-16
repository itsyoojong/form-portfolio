"""Paired DSP candidates isolating access to within-window frame order."""
import copy
import hashlib
import os
from pathlib import Path

import numpy as np
import torch
from torch import nn

from wavlm_gru_training import FrameGRU, _batch_plan, _normalize, _predict, _state_hash, _target_data


VERSION = "form-dsp-temporal-ablation-v1"
ARMS = ("ordered_gru", "mean_mlp", "shuffled_gru")


class FrameMeanMLP(nn.Module):
    """Average the projected frames, then use a similarly sized temporal replacement."""

    def __init__(self, reference_gru):
        super().__init__()
        self.projector = copy.deepcopy(reference_gru.projector)
        self.heads = copy.deepcopy(reference_gru.heads)
        self.temporal = nn.Sequential(nn.Linear(16, 97), nn.GELU(), nn.Linear(97, 32))

    def forward(self, sequence):
        hidden = self.temporal(self.projector(sequence).mean(dim=1))
        return {axis: head(hidden) for axis, head in self.heads.items()}


def _permutations(shape, seed):
    """Generate a separately shuffled frame order for every leading index."""
    rng = np.random.default_rng(seed)
    frame_indices = np.broadcast_to(np.arange(shape[-1], dtype=np.int64), shape)
    return torch.from_numpy(rng.permuted(frame_indices, axis=-1))


def _shuffle_frames(sequence, order):
    return sequence.gather(1, order.unsqueeze(-1).expand_as(sequence))


def _permutation_hash(order):
    return hashlib.sha256(order.numpy().astype("<i8", copy=False).tobytes()).hexdigest()


def _features(records, chunk_frames):
    chunks, spans = [], []
    seen = set()
    for record in records:
        identity = record["sourceHash"], record["id"]
        if identity in seen or not record["chunks"]:
            raise ValueError("Duplicate record identity or record has no chunks")
        seen.add(identity)
        start = len(chunks)
        for chunk in record["chunks"]:
            values = np.asarray(chunk["x"], dtype=np.float32)
            if values.shape != (chunk_frames, 40) or not np.isfinite(values).all():
                raise ValueError("Unexpected DSP chunk shape or nonfinite DSP feature")
            chunks.append(values)
        spans.append((start, len(chunks)))
    return torch.from_numpy(np.stack(chunks)), spans


def fit(train, test, eligible, schema, seed, directory, config):
    """Train identical ordered/shuffled GRUs and a capacity-matched set baseline."""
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
    features, spans = _features([*train, *test], config["chunkFrames"])
    train_chunks = spans[len(train) - 1][1]
    features, normalization = _normalize(features, train_chunks)
    units = [
        index for index, record in enumerate(train)
        if any(eligible[axis] and record["labels"].get(axis) is not None for axis in schema)
    ]
    if not units:
        raise ValueError("No training units for any eligible head")
    unit_order, chunk_order, batch_hash = _batch_plan(units, spans, seed, config)
    labels, weights = _target_data(train, units, eligible, schema)

    training_shuffle_seed, testing_shuffle_seed = np.random.SeedSequence([seed, 115]).spawn(2)
    frame_count = config["chunkFrames"]
    training_order = _permutations((*chunk_order.shape, frame_count), training_shuffle_seed)
    testing_order = _permutations((len(features) - train_chunks, frame_count), testing_shuffle_seed)
    predictions, traces = {}, {}
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    for arm in ARMS:
        torch.manual_seed(seed + 100)
        reference = FrameGRU(40, schema)
        model = FrameMeanMLP(reference) if arm == "mean_mlp" else reference
        temporal = model.temporal if arm == "mean_mlp" else model.gru
        trace = dict(
            batchHash=batch_hash,
            initialGruHash=None if arm == "mean_mlp" else _state_hash(model.gru),
            initialHeadHash=_state_hash(model.heads),
            initialProjectorHash=_state_hash(model.projector),
            initialTemporalHash=_state_hash(temporal),
            parameters=sum(param.numel() for param in model.parameters()),
            projectorParameters=sum(param.numel() for param in model.projector.parameters()),
            temporalParameters=sum(param.numel() for param in temporal.parameters()),
            trainingUnits=len(units), standardizationChunks=train_chunks, loss=[],
        )
        traces[arm] = trace
        optimizer = torch.optim.Adam(model.parameters(), lr=config["learningRate"])
        for step, (chosen, chunks) in enumerate(zip(unit_order, chunk_order, strict=True)):
            batch = features[chunks]
            if arm == "shuffled_gru":
                batch = _shuffle_frames(batch, training_order[step])
            logits = model(batch)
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
                trace["loss"].append({"step": step + 1, "value": float(loss.detach())})

        test_features = features
        if arm == "shuffled_gru":
            test_features = torch.cat((features[:train_chunks], _shuffle_frames(features[train_chunks:], testing_order)))
            trace["trainingShuffleHash"] = _permutation_hash(training_order)
            trace["testShuffleHash"] = _permutation_hash(testing_order)
        predictions[arm] = _predict(model, test_features, train_chunks, test, spans[len(train):], eligible, schema)
        trace["finalProjectorHash"] = _state_hash(model.projector)
        trace["finalHeadHash"] = _state_hash(model.heads)
        trace["finalTemporalHash"] = _state_hash(temporal)

        path = directory / f"{arm}.pt"
        with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as output:
            torch.save(dict(
                version=VERSION, arm=arm, seed=seed, weights=model.state_dict(), normalization={"dsp": normalization},
                classes=schema, eligibleHeads=eligible, trainSourceHashes=sorted(train_hashes), config=config,
                inputWidth=40, projectorWidths=(48, 16), temporalWidths=(16, 97, 32) if arm == "mean_mlp" else (16, 32),
                normalizationStdFloor=0.1, normalizationClip=10, trace=trace,
                permutationPolicy="fixed independent training and testing streams; within window only"
                if arm == "shuffled_gru" else None,
                promotion="private offline candidate only",
            ), output)
    return predictions, traces
