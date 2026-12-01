---
name: linux-desktop
description: Preview and control a private graphical Linux VM from the owner's personal QM web chat.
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

Tell the owner the desktop name. In the same chat, open **Screen** and choose **Private desktop**. If several desktops appear, select the named one. The preview shows the live guest without taking the keyboard or pointer. No app subdomain, port, share token or external viewer is needed.

Choose **Take control** to type and click. Only one controller can write at a time, including other tabs and the agent. Choose **Release control**, or close the panel, to let the agent act again. Other previews stay read-only.

Wait for the terminal or editor to appear before sending input. Reopening the same app keeps the guest running. Files saved in the guest survive app restarts. A new app gets a separate disk.

## Act in the same VM

Use the bundled client from `execute` on the originating personal web turn. Set `APP_ID` to the published app UUID. It uses the current turn's capability; do not print it. Inspect saved screenshots with `files` and observe again after input.

```sh
python3 skills/linux-desktop/control.py "$APP_ID" screen linux-desktop.jpg
python3 skills/linux-desktop/control.py "$APP_ID" type 'mousepad /root/notes.txt'
python3 skills/linux-desktop/control.py "$APP_ID" key ret
python3 skills/linux-desktop/control.py "$APP_ID" pointer 10000 6000 --click
python3 skills/linux-desktop/control.py "$APP_ID" key ctrl s
```

`type` sends ordered US keyboard chords in batches of up to 128. Each batch requires the current turn's authority. If a batch fails, inspect the screen before continuing. `key` sends one QEMU key chord. `pointer` uses a 0–32767 scale on each axis. The client sends only `screen`, `key`, `keys` or `pointer` to `POST /v1/apps/:id/linux-desktop`. There is no shell endpoint.

If input returns `409 desktop_control_busy`, do not retry it automatically. The owner can release control and ask you to continue. You can still inspect the screen. For an authorization refusal, stop. Do not retry with another identity or change sharing, egress or provider settings.

## Operator prerequisites

Use local x86-64 Linux, the Docker app provider, a QM signing key and a private app data volume. Before upgrading core, build the matching image on the Docker host with `docker build -t qm-linux-desktop:lease-v1 local/linux-desktop`. Redeploy existing desktops with that image and their existing volumes. No app subdomain is required for chat control.

Check the backing volume's free space or quota before startup. At boot the sparse guest disk and its ext4 filesystem grow to use available capacity. They never shrink. Capacity is not reserved. Other writers can still exhaust a shared volume. Back up the app volume with the desktop stopped.

The guest uses QEMU software emulation without KVM or a privileged container. Build-time packages come from Debian and Alpine. The running guest has no network adapter.

Run `scripts/linux-desktop-smoke.sh` from a checkout with Node dependencies installed, Docker, OpenSSL, Python 3 and Tesseract. It exercises chat preview, exclusive control, release and saved guest files after restart. The command prints the review capture directory and removes its test database, runtime and guest volume.

To check the guest's controller directly, use an idle, disposable desktop container. Run `docker exec -i "$CONTAINER" python3 - < local/linux-desktop/tests/controller.py`. The test claims control, checks read-only previews and verifies release after the owner's credential expires.
