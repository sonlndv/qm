FROM alpine:3.22 AS guest
RUN apk add --no-cache linux-virt mkinitfs e2fsprogs eudev dbus xorg-server xf86-input-libinput xinit openbox xterm mousepad font-dejavu font-misc-misc
COPY inittab /etc/inittab
COPY xinitrc /root/.xinitrc
COPY screen.conf /etc/X11/xorg.conf.d/screen.conf
RUN mkdir /build /rootfs && cp /boot/vmlinuz-virt /build/vmlinuz && \
    mkinitfs -F 'ata base ext4 virtio' -o /build/initramfs "$(ls /lib/modules)" && \
    cp -a bin etc home lib root sbin usr var /rootfs/ && \
    printf '127.0.0.1 localhost linux-desktop\n::1 localhost\n' > /rootfs/etc/hosts && \
    printf 'linux-desktop\n' > /rootfs/etc/hostname && rm -f /rootfs/etc/resolv.conf && \
    mkdir -p /rootfs/dev /rootfs/proc /rootfs/sys /rootfs/run /rootfs/tmp && chmod 1777 /rootfs/tmp && \
    truncate -s 1G /build/base.raw && mkfs.ext4 -q -d /rootfs /build/base.raw && rm -rf /rootfs && \
    apk add --no-cache qemu-img && qemu-img convert -f raw -O qcow2 -c /build/base.raw /build/desktop.qcow2 && rm /build/base.raw
COPY --chmod=755 grow-root /tmp/grow/grow-root
COPY no-blank.conf /tmp/grow/no-blank.conf
RUN set -o pipefail && apk add --no-cache e2fsprogs-extra && \
    lddtree -l /usr/sbin/resize2fs | sort -u | cpio -pdmL /tmp/grow && \
    cd /tmp/grow && find . | cpio -o -H newc | gzip > /build/grow.cpio.gz

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends qemu-system-x86 qemu-utils novnc python3-aiohttp python3-jwt python3-pil && rm -rf /var/lib/apt/lists/*
COPY --from=guest /build /opt/qm-linux-desktop
RUN install -d -o nobody -g nogroup /data && chmod 644 /opt/qm-linux-desktop/initramfs
COPY --chmod=644 server.py /opt/qm-linux-desktop/server.py
