"""Synthetic checks for the private FORM temporal comparison."""
from pathlib import Path
import tempfile
import unittest

import numpy as np
import torch

import dsp_temporal_training as training
from wavlm_gru_training import FrameGRU


class TemporalTrainingTest(unittest.TestCase):
    def test_mean_model_ignores_frame_order_without_ignoring_content(self):
        torch.manual_seed(3)
        reference = FrameGRU(40, {"t": [-1, 0, 1]})
        model = training.FrameMeanMLP(reference).eval()
        features = torch.randn(3, 16, 40)
        order = training._permutations(features.shape[:2], 17)
        with torch.inference_mode():
            initial = model(features)["t"]
            shuffled = model(training._shuffle_frames(features, order))["t"]
            changed = model(features + 2)["t"]
        torch.testing.assert_close(initial, shuffled, atol=1e-6, rtol=1e-6)
        self.assertGreater((initial - changed).abs().max().item(), 1e-5)

    def test_shuffle_reorders_complete_frames_within_each_window(self):
        features = torch.arange(4 * 16 * 40).reshape(4, 16, 40)
        global_rng = torch.random.get_rng_state()
        order = training._permutations(features.shape[:2], 19)
        self.assertTrue(torch.equal(order, training._permutations(features.shape[:2], 19)))
        self.assertFalse(torch.equal(order, training._permutations(features.shape[:2], 20)))
        self.assertTrue(torch.equal(global_rng, torch.random.get_rng_state()))
        for window in order:
            self.assertEqual(sorted(window.tolist()), list(range(16)))
        self.assertEqual(len({tuple(window.tolist()) for window in order}), len(order))

        shuffled = training._shuffle_frames(features, order)
        for window in range(len(features)):
            torch.testing.assert_close(shuffled[window], features[window, order[window]])
        self.assertFalse(torch.equal(shuffled, features))
        torch.testing.assert_close(features, torch.arange(features.numel()).reshape(features.shape))

    def test_small_fit_pairs_projector_heads_gru_and_units(self):
        rng = np.random.default_rng(7)
        schema = {"t": [-1, 0, 1], "w": [-1, 0, 1]}
        eligible = {"t": True, "w": False}
        config = dict(classifierSteps=2, batchSize=2, chunkFrames=16, learningRate=.002)

        def record(key, source, label, offset=0):
            return {
                "id": key, "sourceHash": source, "labels": {"t": label, "w": None},
                "chunks": [{"startSample": 0, "endSample": 6080,
                            "x": (rng.standard_normal((16, 40)) + offset).astype(np.float32)}],
            }

        train = [record(f"train-{index}", f"source-{index}", label) for index, label in enumerate(schema["t"])]
        test = [record("held-out-unit", "held-out-source", 1, offset=10000)]
        with tempfile.TemporaryDirectory() as directory:
            predictions, traces = training.fit(train, test, eligible, schema, 29, directory, config)
            self.assertEqual(set(predictions), {"ordered_gru", "mean_mlp", "shuffled_gru"})
            self.assertEqual(set(traces), set(predictions))
            for key in ("batchHash", "initialHeadHash", "initialProjectorHash"):
                self.assertEqual(len({trace[key] for trace in traces.values()}), 1)
            self.assertEqual(traces["ordered_gru"]["initialGruHash"], traces["shuffled_gru"]["initialGruHash"])
            self.assertIsNotNone(traces["ordered_gru"]["initialGruHash"])
            self.assertIsNone(traces["mean_mlp"]["initialGruHash"])
            self.assertLessEqual(abs(traces["mean_mlp"]["parameters"] - traces["ordered_gru"]["parameters"]), 15)
            self.assertNotEqual(traces["shuffled_gru"]["trainingShuffleHash"], traces["shuffled_gru"]["testShuffleHash"])
            train_frames = torch.from_numpy(np.stack([unit["chunks"][0]["x"] for unit in train]))
            train_mean = train_frames.mean(dim=(0, 1))
            for arm, rows in predictions.items():
                self.assertEqual(
                    [(row["axis"], row["sourceHash"], row["unit"], row["truth"]) for row in rows],
                    [("t", "held-out-source", "held-out-unit", 1)],
                )
                checkpoint = Path(directory) / f"{arm}.pt"
                self.assertEqual(checkpoint.stat().st_mode & 0o777, 0o600)
                state = torch.load(checkpoint, map_location="cpu", weights_only=True)
                torch.testing.assert_close(state["normalization"]["dsp"]["mean"], train_mean)


if __name__ == "__main__":
    unittest.main()
