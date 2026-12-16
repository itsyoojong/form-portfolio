"""Paired offline DSP and frozen AST candidates using FORM's mean-pool MLP."""
import os
from pathlib import Path

import numpy as np
import torch
from torch import nn

from dsp_temporal_training import FrameMeanMLP, _features
from wavlm_gru_training import FrameGRU, _batch_plan, _normalize, _predict, _state_hash, _target_data


VERSION = "form-dsp-ast-mean-mlp-v1"
ARMS = ("dsp", "ast", "fusion")


def _ast_tensor(records, ast_features, frame_count):
    matrices = []
    for record in records:
        for chunk in record["chunks"]:
            key = record["sourceHash"], chunk["startSample"], chunk["endSample"]
            if key[1] >= key[2] or key not in ast_features:
                raise ValueError("Missing or invalid AST chunk")
            matrix = np.asarray(ast_features[key], dtype=np.float32)
            if matrix.shape != (frame_count, 768) or not np.isfinite(matrix).all():
                raise ValueError("Unexpected AST shape or nonfinite AST feature")
            matrices.append(matrix)
    return torch.from_numpy(np.stack(matrices))


def _model(input_width, schema, seed):
    torch.manual_seed(seed + 100)
    model = FrameMeanMLP(FrameGRU(40, schema))
    if input_width != 40:
        # Match the historical DSP initialization for every shared layer. Only
        # the first linear layer needs new parameters for each larger input.
        model.projector[0] = nn.Linear(input_width, 48)
    return model


def fit(train, test, eligible, schema, ast_features, seed, directory, config):
    """Train and evaluate three modality arms on the same window draws."""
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
    records = [*train, *test]
    dsp, spans = _features(records, config["chunkFrames"])
    ast = _ast_tensor(records, ast_features, config["chunkFrames"])
    train_chunks = spans[len(train) - 1][1]
    dsp, dsp_norm = _normalize(dsp, train_chunks)
    ast, ast_norm = _normalize(ast, train_chunks)
    units = [
        index for index, record in enumerate(train)
        if any(eligible[axis] and record["labels"].get(axis) is not None for axis in schema)
    ]
    if not units:
        raise ValueError("No training units for any eligible head")
    unit_order, chunk_order, batch_hash = _batch_plan(units, spans, seed, config)
    labels, weights = _target_data(train, units, eligible, schema)

    predictions, traces = {}, {}
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    for arm in ARMS:
        if arm == "dsp":
            features, normalization = dsp, {"dsp": dsp_norm}
        elif arm == "ast":
            features, normalization = ast, {"ast": ast_norm}
        else:
            features = torch.cat((dsp, ast), dim=-1)
            normalization = {"dsp": dsp_norm, "ast": ast_norm}
        model = _model(features.shape[-1], schema, seed)
        trace = dict(
            batchHash=batch_hash,
            initialGruHash=None,
            initialHeadHash=_state_hash(model.heads),
            initialProjectorHash=_state_hash(model.projector),
            initialTemporalHash=_state_hash(model.temporal),
            parameters=sum(param.numel() for param in model.parameters()),
            projectorParameters=sum(param.numel() for param in model.projector.parameters()),
            temporalParameters=sum(param.numel() for param in model.temporal.parameters()),
            trainingUnits=len(units), standardizationChunks=train_chunks, loss=[],
        )
        if traces and any(trace[key] != traces["dsp"][key] for key in (
            "batchHash", "initialHeadHash", "initialTemporalHash", "temporalParameters",
        )):
            raise ValueError("Common MLP or head initial state differs")
        traces[arm] = trace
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
                trace["loss"].append({"step": step + 1, "value": float(loss.detach())})

        predictions[arm] = _predict(model, features, train_chunks, test, spans[len(train):], eligible, schema)
        trace["finalProjectorHash"] = _state_hash(model.projector)
        trace["finalHeadHash"] = _state_hash(model.heads)
        trace["finalTemporalHash"] = _state_hash(model.temporal)

        path = directory / f"{arm}.pt"
        with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as output:
            torch.save(dict(
                version=VERSION, arm=arm, seed=seed, weights=model.state_dict(), normalization=normalization,
                classes=schema, eligibleHeads=eligible, trainSourceHashes=sorted(train_hashes), config=config,
                inputWidth=features.shape[-1], projectorWidths=(48, 16), temporalWidths=(16, 97, 32),
                normalizationStdFloor=0.1, normalizationClip=10, trace=trace,
                promotion="private offline candidate only",
            ), output)
    return predictions, traces
