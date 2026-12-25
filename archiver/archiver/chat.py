"""Turns a TwitchDownloader chat JSON into a compact replay file plus chat statistics."""

import logging
import math
import re
from collections import Counter

import requests

log = logging.getLogger(__name__)

WORD = re.compile(r"(\s+)")
LINK = re.compile(r"(?:https?://|www\.)[^\s<>]+", re.I)


def fetch_third_party_emotes(twitch_user_id: str) -> dict:
    """Map emote name -> ref ("7tv:<id>" / "bttv:<id>") for global and channel 7TV/BTTV emotes."""
    emotes = {}

    def safe_get(url):
        try:
            res = requests.get(url, timeout=20)
            return res.json() if res.ok else None
        except (requests.RequestException, ValueError):
            log.warning("Could not load emotes from %s", url)
            return None

    bttv_global = safe_get("https://api.betterttv.net/3/cached/emotes/global") or []
    bttv_channel = safe_get(f"https://api.betterttv.net/3/cached/users/twitch/{twitch_user_id}") or {}
    for e in bttv_global + bttv_channel.get("channelEmotes", []) + bttv_channel.get("sharedEmotes", []):
        emotes[e["code"]] = f"bttv:{e['id']}"

    stv_global = safe_get("https://7tv.io/v3/emote-sets/global") or {}
    stv_channel = safe_get(f"https://7tv.io/v3/users/twitch/{twitch_user_id}") or {}
    for e in (stv_global.get("emotes") or []) + ((stv_channel.get("emote_set") or {}).get("emotes") or []):
        emotes[e["name"]] = f"7tv:{e['id']}"

    log.info("Loaded %d third-party emotes", len(emotes))
    return emotes


def extract_chapters(chat_json: dict, duration_seconds: int) -> list:
    chapters = []
    for ch in (chat_json.get("video") or {}).get("chapters") or []:
        game = ch.get("gameDisplayName") or ch.get("description")
        if not game:
            continue
        start = int((ch.get("startMilliseconds") or 0) / 1000)
        length = int((ch.get("lengthMilliseconds") or 0) / 1000) or max(0, duration_seconds - start)
        chapters.append({"game": game, "start_seconds": start, "length_seconds": length})
    return chapters


def count_links(body: str) -> int:
    return len(LINK.findall(body or ""))


def count_mentions(body: str, channel: str) -> int:
    """Count @channel mentions. An @ inside a URL, such as tiktok.com/@sennyk4, does not count."""
    text = LINK.sub(" ", body or "")
    return len(re.findall(rf"(?<!\w)@{re.escape(channel)}(?!\w)", text, re.I))


def process_chat(chat_json: dict, duration_seconds: int, third_party: dict, channel: str = "sennyk4") -> tuple:
    """Returns (compact_replay, stats)."""
    replay = []
    chatters = Counter()
    links = Counter()
    mentions = Counter()
    emote_sends = Counter()
    display_names = {}
    emotes = Counter()
    emote_refs = {}
    bits = 0
    timeline = [0] * max(1, math.ceil(duration_seconds / 60))
    channel = (channel or "sennyk4").lower()

    for comment in chat_json.get("comments") or []:
        commenter = comment.get("commenter") or {}
        message = comment.get("message") or {}
        login = (commenter.get("name") or commenter.get("display_name") or "").lower()
        if not login:
            continue
        display = commenter.get("display_name") or login
        offset = float(comment.get("content_offset_seconds") or 0)

        fragments = []
        emotes_in_message = 0
        for frag in message.get("fragments") or [{"text": message.get("body", ""), "emoticon": None}]:
            text = frag.get("text") or ""
            emoticon = frag.get("emoticon")
            if emoticon and emoticon.get("emoticon_id"):
                ref = emoticon["emoticon_id"]
                fragments.append([ref, text])
                emotes[text] += 1
                emote_refs[text] = ref
                emotes_in_message += 1
                continue
            buffer = ""
            for part in WORD.split(text):
                ref = third_party.get(part)
                if ref:
                    if buffer:
                        fragments.append(buffer)
                        buffer = ""
                    fragments.append([ref, part])
                    emotes[part] += 1
                    emote_refs[part] = ref
                    emotes_in_message += 1
                else:
                    buffer += part
            if buffer:
                fragments.append(buffer)

        body = message.get("body") or "".join(
            frag if isinstance(frag, str) else frag[1] for frag in fragments
        )
        replay.append([round(offset, 2), display, message.get("user_color"), fragments])
        chatters[login] += 1
        links[login] += count_links(body)
        mentions[login] += count_mentions(body, channel)
        emote_sends[login] += emotes_in_message
        display_names[login] = display
        bits += int(message.get("bits_spent") or 0)
        minute = int(offset // 60)
        if minute >= len(timeline):
            timeline.extend([0] * (minute - len(timeline) + 1))
        timeline[minute] += 1

    replay.sort(key=lambda c: c[0])
    stats = {
        "message_count": sum(chatters.values()),
        "unique_chatters": len(chatters),
        "bits": bits,
        "timeline": timeline,
        "chatters": [
            {
                "login": login,
                "display_name": display_names[login],
                "count": n,
                "links": links[login],
                "mentions": mentions[login],
                "emotes": emote_sends[login],
            }
            for login, n in chatters.items()
        ],
        "emotes": [{"name": name, "id": emote_refs[name], "count": n} for name, n in emotes.most_common(200)],
    }
    return {"comments": replay}, stats
