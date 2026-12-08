#!/usr/bin/env python3
"""Writes app/src/main/res/values/firebase.xml from a Firebase project's google-services.json (the values the
google-services Gradle plugin would generate), which turns on notifications on Android (PushService.kt).

    python3 android/firebase_values.py path/to/google-services.json
"""
import json
import os
import sys
from xml.sax.saxutils import escape

PACKAGE = "com.kadaliao.dshbots"

g = json.load(open(sys.argv[1]))
client = next(c for c in g["client"] if c["client_info"]["android_client_info"]["package_name"] == PACKAGE)
values = {
    "google_app_id": client["client_info"]["mobilesdk_app_id"],
    "google_api_key": client["api_key"][0]["current_key"],
    "gcm_defaultSenderId": g["project_info"]["project_number"],
    "project_id": g["project_info"]["project_id"],
}
if g["project_info"].get("storage_bucket"):
    values["google_storage_bucket"] = g["project_info"]["storage_bucket"]
out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "app/src/main/res/values/firebase.xml")
os.makedirs(os.path.dirname(out), exist_ok=True)
with open(out, "w") as f:
    f.write('<?xml version="1.0" encoding="utf-8"?>\n<!-- From google-services.json by android/firebase_values.py. -->\n<resources>\n')
    for k, v in values.items():
        f.write(f'    <string name="{k}" translatable="false">{escape(v)}</string>\n')
    f.write("</resources>\n")
print("wrote", out, "for project", values["project_id"])
