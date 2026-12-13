"""AWS Lambda function, triggered by an S3 "object created" event.

When an artwork file lands in the bucket, it reads the file's size and type
and tells the API on Google Cloud Run, which marks the commission as processed.
The shared secret for that call is read from AWS Secrets Manager.
"""

import json
import os
import urllib.parse
import urllib.request

import boto3

s3 = boto3.client("s3")
secrets = boto3.client("secretsmanager")

_cached_secret = None


def get_secret():
    """Read the shared secret once and reuse it while the function stays warm."""
    global _cached_secret
    if _cached_secret is None:
        response = secrets.get_secret_value(SecretId=os.environ["SECRET_ARN"])
        _cached_secret = response["SecretString"]
    return _cached_secret


def handler(event, context):
    api_url = os.environ["API_URL"].rstrip("/")
    done = 0

    for record in event.get("Records", []):
        bucket = record["s3"]["bucket"]["name"]
        # S3 sends the key URL-encoded.
        key = urllib.parse.unquote_plus(record["s3"]["object"]["key"])
        size = record["s3"]["object"].get("size", 0)

        head = s3.head_object(Bucket=bucket, Key=key)
        content_type = head.get("ContentType", "application/octet-stream")

        body = json.dumps({"key": key, "size": size, "contentType": content_type}).encode("utf-8")
        request = urllib.request.Request(
            f"{api_url}/internal/processed",
            data=body,
            method="POST",
            headers={
                "Content-Type": "application/json",
                "x-internal-secret": get_secret(),
            },
        )
        # A failed call raises an error, so Lambda retries the event by itself.
        with urllib.request.urlopen(request, timeout=10) as response:
            print(f"Reported {key} ({size} bytes, {content_type}): HTTP {response.status}")
        done += 1

    return {"processed": done}
