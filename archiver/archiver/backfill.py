"""One-shot refresh of link, mention, and emote stats for already archived VODs."""

import logging

from .config import Config
from .main import Archiver

log = logging.getLogger("archiver")


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    archiver = Archiver(Config.from_env())
    archiver.backfill_chat_stats()


if __name__ == "__main__":
    main()
