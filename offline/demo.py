"""Test the effect of frame order using paired synthetic ramps."""
from tempfile import TemporaryDirectory

import numpy as np

from dsp_temporal_training import fit


def ramps(source, pairs, rng):
    records = []
    for pair in range(pairs):
        frames = rng.normal(0, .15, (16, 40)).astype(np.float32)
        frames[:, :4] += np.linspace(-1, 1, 16)[:, None]
        for label, values in enumerate((frames, frames[::-1])):
            records.append(dict(
                id=f"{source}-{pair}-{label}", sourceHash=source,
                labels={"direction": label}, chunks=[{"x": values.copy()}],
            ))
    return records


def main():
    rng = np.random.default_rng(29)
    train, test = ramps("train", 24, rng), ramps("test", 12, rng)
    config = dict(classifierSteps=60, batchSize=16, chunkFrames=16, learningRate=.002)
    with TemporaryDirectory() as directory:
        predictions, _ = fit(train, test, {"direction": True}, {"direction": [0, 1]},
                             29, directory, config)
    print("Synthetic time direction only | balanced classes | no voice data")
    for name, rows in predictions.items():
        correct = sum(row["prediction"] == row["truth"] for row in rows)
        print(f"{name:14}  {correct}/{len(rows)}")


if __name__ == "__main__":
    main()
