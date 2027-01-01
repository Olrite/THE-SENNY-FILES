"""locate_part must place a live piece even when the stream ends on a static frame."""

import random
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from archiver.download import locate_part


def packets(sizes, start=0.0, fps=60.0):
    return [(start + index / fps, size) for index, size in enumerate(sizes)]


def unique_sizes(count, seed):
    rng = random.Random(seed)
    return [rng.randint(800, 40000) for _ in range(count)]


class LocatePartTests(unittest.TestCase):
    def test_places_piece_with_static_ending(self):
        vod_sizes = unique_sizes(2400, 1)
        vod_sizes[-240:] = [72] * 240
        part_sizes = vod_sizes[180:]
        offset = locate_part(packets(vod_sizes), packets(part_sizes, start=12.5))
        self.assertIsNotNone(offset)
        self.assertAlmostEqual(offset, 3.0, places=2)

    def test_places_piece_with_unique_ending(self):
        vod_sizes = unique_sizes(1800, 2)
        part_sizes = vod_sizes[90:]
        offset = locate_part(packets(vod_sizes), packets(part_sizes, start=4.0))
        self.assertIsNotNone(offset)
        self.assertAlmostEqual(offset, 1.5, places=2)

    def test_rejects_unrelated_piece(self):
        vod_sizes = unique_sizes(1200, 3)
        part_sizes = unique_sizes(900, 4)
        self.assertIsNone(locate_part(packets(vod_sizes), packets(part_sizes)))


if __name__ == "__main__":
    unittest.main()
