"""Synthetic smoke checks with no model downloads or private input."""
import tempfile
import unittest
from pathlib import Path

import numpy as np
import torch

from wavlm_gru_training import ARMS, fit


class TrainerCheck(unittest.TestCase):
    def setUp(self):
        self.schema = {"t": [-1, 0, 1], "w": [-1, 0, 1], "n": [0, 1]}
        self.eligible = {"t": True, "w": True, "n": False}
        self.config = dict(classifierSteps=2, batchSize=2, chunkFrames=16, learningRate=0.002)
        self.features = {}
        self.train = []
        for index, label in enumerate((-1, 0, 1)):
            self.train.append(self.unit("train", index, label, {"t": label, "w": label, "n": None}))
        self.test = [self.unit(
            "test", 3, 10000, {"t": None, "w": 1, "n": 0},
        )]

    def unit(self, source, index, value, labels):
        self.features[(source, index, index + 1)] = np.full((16, 768), value, dtype=np.float32)
        return {
            "id": str(index), "sourceHash": source, "labels": labels,
            "chunks": [{"startSample": index, "endSample": index + 1, "x": np.full((16, 40), value, dtype=np.float32)}],
        }

    def test_paired_training_frozen_stats_and_missing_label_mask(self):
        with tempfile.TemporaryDirectory() as directory:
            predictions, traces = fit(
                self.train, self.test, self.eligible, self.schema, self.features, 11, directory, self.config,
            )
            self.assertEqual(set(predictions), set(ARMS))
            for key in ("batchHash", "initialGruHash", "initialHeadHash"):
                self.assertEqual(len({arm[key] for arm in traces.values()}), 1)
            for arm in ARMS:
                self.assertEqual(len(predictions[arm]), 1)
                by_axis = {row["axis"]: row for row in predictions[arm]}
                self.assertEqual(set(by_axis), {"w"})
                self.assertEqual(by_axis["w"]["truth"], 1)
                self.assertNotEqual(traces[arm]["initialProjectorHash"], traces[arm]["finalProjectorHash"])
                path = Path(directory) / f"{arm}.pt"
                self.assertEqual(path.stat().st_mode & 0o777, 0o600)
                checkpoint = torch.load(path, weights_only=True, map_location="cpu")
                for normalization in checkpoint["normalization"].values():
                    torch.testing.assert_close(normalization["mean"], torch.zeros_like(normalization["mean"]))

    def test_rejects_held_out_source_leakage(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(ValueError, "source leakage"):
                fit(self.train, [self.train[0]], self.eligible, self.schema, self.features, 11, directory, self.config)
            self.assertEqual(list(Path(directory).iterdir()), [])


if __name__ == "__main__":
    unittest.main()
