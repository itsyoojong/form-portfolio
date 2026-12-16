"""Synthetic checks for paired FORM DSP and AST input comparisons."""
from pathlib import Path
import tempfile
import unittest

try:
    import numpy as np
    import torch
except ModuleNotFoundError as error:
    if error.name not in {"numpy", "torch"}:
        raise
    raise unittest.SkipTest(f"Offline {error.name} runtime is unavailable") from error

import ast_mlp_training as training
import dsp_temporal_training as reference


class ASTTrainingTest(unittest.TestCase):
    def setUp(self):
        self.schema = {"t": [-1, 0, 1], "w": [-1, 0, 1], "n": [0, 1]}
        self.eligible = {"t": True, "w": True, "n": False}
        self.config = dict(classifierSteps=3, batchSize=3, chunkFrames=16, learningRate=0.002)
        self.features = {}
        self.rng = np.random.default_rng(11)
        self.train = [
            self.record("train", i, {"t": label, "w": label, "n": None})
            for i, label in enumerate((-1, 0, 1))
        ]
        self.test = [self.record("test", 0, {"t": None, "w": 1, "n": 0})]

    def record(self, source, index, labels):
        chunks = []
        for offset in range(1 + index):
            start = index * 10000 + offset * 1200
            end = start + 1100
            chunks.append(dict(x=self.rng.normal(size=(16, 40)).astype(np.float32),
                               startSample=start, endSample=end))
            ast = self.rng.normal(size=(16, 768)).astype(np.float32)
            if source == "test":
                ast += 100
            self.features[(source, start, end)] = ast
        return dict(sourceHash=source, id=f"{source}-{index}", labels=labels, chunks=chunks)

    def fit(self, directory, test=None):
        return training.fit(
            self.train, self.test if test is None else test, self.eligible, self.schema, self.features,
            11, directory, self.config,
        )

    def test_reference_replay_and_arm_pairing(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            old_rows, old_trace = reference.fit(
                self.train, self.test, self.eligible, self.schema, 11, folder / "old", self.config,
            )
            rows, trace = self.fit(folder / "candidate")
            self.assertEqual(old_rows["mean_mlp"], rows["dsp"])
            self.assertEqual(old_trace["mean_mlp"], trace["dsp"])
            for key in ("batchHash", "initialHeadHash", "initialTemporalHash"):
                self.assertEqual(len({trace[arm][key] for arm in training.ARMS}), 1)
            old = torch.load(folder / "old" / "mean_mlp.pt", weights_only=True)
            replay = torch.load(folder / "candidate" / "dsp.pt", weights_only=True)
            self.assertEqual(set(old["weights"]), set(replay["weights"]))
            for field in old["weights"]:
                self.assertTrue(torch.equal(old["weights"][field], replay["weights"][field]))
            for key in ("mean", "std"):
                self.assertTrue(torch.equal(old["normalization"]["dsp"][key], replay["normalization"]["dsp"][key]))

            for arm, width in (("dsp", 40), ("ast", 768), ("fusion", 808)):
                path = folder / "candidate" / f"{arm}.pt"
                self.assertEqual(path.stat().st_mode & 0o777, 0o600)
                checkpoint = torch.load(path, weights_only=True)
                self.assertEqual(checkpoint["inputWidth"], width)
                expected_cases = [("w", 1)]
                self.assertEqual([(row["axis"], row["truth"]) for row in rows[arm]],
                                 expected_cases)
                if arm != "dsp":
                    observed = checkpoint["normalization"]["ast"]["mean"]
                    train_chunks = torch.from_numpy(np.stack([
                        self.features[(row["sourceHash"], chunk["startSample"], chunk["endSample"])]
                        for row in self.train for chunk in row["chunks"]
                    ]))
                    self.assertTrue(torch.equal(observed, train_chunks.mean(dim=(0, 1))))

    def test_rejects_source_overlap_without_creating_checkpoints(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            with self.assertRaisesRegex(ValueError, "source leakage"):
                self.fit(folder, test=[self.train[0]])
            self.assertEqual(list(folder.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
