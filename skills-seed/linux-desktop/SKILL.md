---
name: linux-desktop
description: Work beside the person in one live, private graphical Linux VM. Use only on request, in the owner's personal QM web conversation, on an installation with the local desktop image and signed app subdomains.
---

# Linux desktop

The browser and the agent share one Alpine Linux machine with Openbox, Mousepad and a terminal. It is not the agent sandbox or the person's workstation. The guest has no network adapter, mounted host folders, clipboard bridge or QM credentials. Do not enter credentials or copy private data into it.

## Open a desktop

Use a private personal web chat. Reuse the person's existing desktop when requested. For a new one, load this skill with `skills` on the selected sandbox, then run this in its workspace:

```sh
dir=$(mktemp -d "$PWD/linux-desktop.XXXXXX")
cp skills/linux-desktop/control.py "$dir/"
basename "$dir"
```

Call `apps` with `action: "publish"`, the printed workspace-relative `dir`, a new private app `name`, the same `sandbox_id`, and this exact `entrypoint`:

```
/usr/bin/python3 -I /opt/qm-linux-desktop/server.py
```

The Docker app provider starts the operator's installed image, not code from the sandbox. Return only the signed-in QM **app subdomain** link, never an IP, a port, an external viewer, or a share token. If only a `/d/` link exists, the operator must configure isolated app subdomains before use. Never change sharing, egress, grants or provider settings to make it work.

The owner can type and click directly in noVNC. Wait for a desktop before acting. Ask the person to pause their input while you type. The first boot copies the guest disk and starts Linux; reopening the same running app does not reset the machine. Saving in the guest writes to this app's durable volume. Normal app stop/restart retains it. A new app gets a new disk.

## Act in the same VM

Use the bundled client from `execute` on the originating personal web turn. Set `APP_ID` to the published app UUID. It uses the current turn's capability; do not print it. Inspect saved screenshots with `files` and observe again after input.

```sh
python3 skills/linux-desktop/control.py "$APP_ID" screen linux-desktop.jpg
python3 skills/linux-desktop/control.py "$APP_ID" type 'mousepad /root/notes.txt'
python3 skills/linux-desktop/control.py "$APP_ID" key ret
python3 skills/linux-desktop/control.py "$APP_ID" pointer 10000 6000 --click
python3 skills/linux-desktop/control.py "$APP_ID" key ctrl s
```

`type` uses US keyboard characters. `key` sends a QEMU key chord. `pointer` uses a 0–32767 scale on both axes. The client sends only `screen`, `key` or `pointer` to `POST /v1/apps/:id/linux-desktop`; the guest has no shell endpoint.

A refused request means stop, not retry as another user. No shared chat, automation, impersonation, or read grant authorizes control. Never grant someone app write access: it allows replacing the server and reading the guest disk. An app that has been shared should not be reused for private data even if sharing is later removed.

## Operator prerequisites

Local x86-64 Linux, Docker app provider, a working signed QM app-subdomain gateway with app-scoped viewer keys, and a private app data volume. Build the optional image on the Docker host with `docker build -t qm-linux-desktop:local local/linux-desktop`. Check disk, available memory and CPU first. This uses QEMU software emulation (TCG), not KVM or a privileged container. No changes to existing app images, grants or egress are needed. Build-time dependencies come from Debian and Alpine package repositories; the running guest is offline.

Run `scripts/linux-desktop-smoke.sh` from a checkout with Node dependencies installed, Docker, Chromium, its matching ChromeDriver, OpenSSL, Python 3 and Tesseract. It boots a synthetic guest, drives a native editor through the app gateway and agent control endpoint, restarts the app, and checks the saved text. The command prints the review capture directory and removes its test database, runtime and guest volume.
