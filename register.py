#!/usr/bin/env python3
"""
Register "Meet New People" as a public service on Usion.

This mirrors microservices/video-editor/register.py. It upserts a document into
the `services` collection and sets `is_published: True` so the service appears in
/api/services and /api/explore.

Usage
  # Load prod Mongo URL from backend/.env and publish against Railway prod:
  python register.py \
      --mongo-url "$(grep ^DATABASE_URL ../../backend/.env | cut -d= -f2-)" \
      --db-name mongolai

  # Or override the iframe URL (e.g. point at a dev deploy):
  python register.py --iframe-url http://localhost:3009

The script is idempotent — run it as many times as you like. On first insert it
also seeds `creator_id` from the first user in the database (same trick as
video-editor/register.py).
"""
import argparse
import asyncio
import sys
from datetime import datetime, timezone

SERVICE_ID = "meet-new-people-5332ad3c"
SERVICE_NAME = "Meet New People"
SERVICE_DESCRIPTION = (
    "Random video chat with strangers nearby. Pick your gender and a search "
    "radius from 3–30 km to match by location. Tap the heart on both sides to "
    "open a private chat automatically. Once per day you can bring your last "
    "match back for a small fee if you change your mind."
)
# Versioned production artwork; source: backend/static/seed-assets/meet-new-people.
SERVICE_IMAGE = "https://mongolgpt-messenger.s3.ap-southeast-1.amazonaws.com/services/icons/meet-new-people-5332ad3c/cf6b816745b092a63b1f2661.webp"
SERVICE_TAGS = ["social", "chat", "video", "realtime", "iframe"]
IFRAME_URL = "https://random-chat-production-31c3.up.railway.app"
# Per-action pricing (Please-go-back button) is charged inside the iframe via
# PAYMENT_REQUEST, exactly like video-editor. The base service cost is zero.
COST = 0
HEADER_THEME = "dark"


async def main():
    parser = argparse.ArgumentParser(description="Register Meet New People service")
    parser.add_argument(
        "--mongo-url",
        default="mongodb://localhost:27017",
        help="MongoDB connection string. For prod, pass DATABASE_URL from backend/.env.",
    )
    parser.add_argument("--db-name", default="mongolai")
    parser.add_argument(
        "--iframe-url",
        default=IFRAME_URL,
        help="Override iframe URL (e.g. http://localhost:3009 for dev).",
    )
    parser.add_argument(
        "--image-url",
        default=SERVICE_IMAGE,
        help="Override the service card image URL.",
    )
    parser.add_argument(
        "--unpublish",
        action="store_true",
        help="Set is_published=False instead of publishing. Safe rollback switch.",
    )
    args = parser.parse_args()

    try:
        from motor.motor_asyncio import AsyncIOMotorClient
    except ImportError:
        print("ERROR: motor not installed. Run: pip install motor")
        sys.exit(1)

    client = AsyncIOMotorClient(args.mongo_url)
    db = client[args.db_name]

    is_published = not args.unpublish

    existing = await db.services.find_one({"id": SERVICE_ID})
    if existing:
        await db.services.update_one(
            {"id": SERVICE_ID},
            {
                "$set": {
                    "name": SERVICE_NAME,
                    "description": SERVICE_DESCRIPTION,
                    "image": args.image_url,
                    "iframe_url": args.iframe_url,
                    "tags": SERVICE_TAGS,
                    "is_published": is_published,
                    "header_theme": HEADER_THEME,
                }
            },
        )
        print(f"Updated service: {SERVICE_ID} (is_published={is_published})")
    else:
        user = await db.users.find_one({})
        if not user:
            print("ERROR: No users found in database. Create a user first.")
            sys.exit(1)

        creator_id = user.get("id", str(user.get("_id")))
        await db.services.insert_one(
            {
                "id": SERVICE_ID,
                "name": SERVICE_NAME,
                "description": SERVICE_DESCRIPTION,
                "creator_id": creator_id,
                "image": args.image_url,
                "iframe_url": args.iframe_url,
                "cost": COST,
                "tags": SERVICE_TAGS,
                "header_theme": HEADER_THEME,
                "rating": 0,
                "review_count": 0,
                "is_published": is_published,
                "is_system_default_service": False,
                "created_at": datetime.now(timezone.utc).isoformat(),
            }
        )
        print(f"Created service: {SERVICE_ID} (is_published={is_published})")

    print(f"  iframe_url: {args.iframe_url}")
    print(f"  image:      {args.image_url}")
    print("\nDone.")
    client.close()


if __name__ == "__main__":
    asyncio.run(main())
