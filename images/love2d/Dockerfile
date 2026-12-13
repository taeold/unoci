FROM --platform=linux/arm64 debian:trixie-slim

ENV DEBIAN_FRONTEND=noninteractive \
    DISPLAY=:0 \
    SDL_VIDEODRIVER=x11 \
    SDL_AUDIODRIVER=alsa \
    LOVE_GRAPHICS_USE_OPENGLES=1 \
    ALSOFT_DRIVERS=alsa \
    XDG_RUNTIME_DIR=/tmp \
    HOME=/root

RUN mkdir -p /usr/share/man/man6 /etc/openal /etc/X11/xorg.conf.d /app \
    && touch /usr/share/man/man6/love-11.5.6.gz \
    && apt-get update && apt-get install -y --no-install-recommends \
      love \
      libgl1-mesa-dri \
      libegl1 \
      libgles2 \
      libgbm1 \
      libdrm2 \
      libasound2t64 \
      libopenal1 \
      xserver-xorg-core \
      xserver-xorg-input-evdev \
      xkb-data \
      x11-xkb-utils \
      fonts-dejavu-core \
    && printf '[general]\ndrivers = alsa\n\n[alsa]\ndevice = hw:0,0\n' > /etc/openal/alsoft.conf \
    && cat <<'EOF' > /etc/X11/xorg-unkernel.conf
Section "ServerFlags"
    Option "AutoAddDevices" "false"
    Option "AutoEnableDevices" "false"
    Option "AutoAddGPU" "false"
    Option "DontVTSwitch" "true"
    Option "BlankTime" "0"
    Option "StandbyTime" "0"
    Option "SuspendTime" "0"
    Option "OffTime" "0"
EndSection

Section "Device"
    Identifier "VirtioGPU"
    Driver "modesetting"
    Option "kmsdev" "/dev/dri/card0"
    Option "AccelMethod" "glamor"
EndSection

Section "Screen"
    Identifier "Screen0"
    Device "VirtioGPU"
EndSection

Section "InputDevice"
    Identifier "Kbd0"
    Driver "evdev"
    Option "Device" "/dev/input/event0"
    Option "XkbRules" "evdev"
    Option "XkbModel" "pc105"
    Option "XkbLayout" "us"
EndSection

Section "InputDevice"
    Identifier "Tablet0"
    Driver "evdev"
    Option "Device" "/dev/input/event2"
EndSection

Section "ServerLayout"
    Identifier "Layout0"
    Screen "Screen0"
    InputDevice "Kbd0" "CoreKeyboard"
    InputDevice "Tablet0" "CorePointer"
EndSection
EOF
RUN cat <<'EOF' > /usr/local/bin/love-run
#!/bin/sh
set -e
export DISPLAY=:0
export SDL_VIDEODRIVER=x11
export SDL_AUDIODRIVER=alsa
export ALSOFT_DRIVERS=alsa
export LOVE_GRAPHICS_USE_OPENGLES=1
export XDG_RUNTIME_DIR=/tmp
mkdir -p /tmp/.X11-unix
chmod 1777 /tmp/.X11-unix
if [ ! -S /tmp/.X11-unix/X0 ]; then
  /usr/lib/xorg/Xorg :0 -config /etc/X11/xorg-unkernel.conf -configdir /nonexistent -noreset -nolisten tcp -sharevts -novtswitch -logfile /tmp/Xorg.log >/tmp/Xorg.out 2>&1 &
  i=0
  while [ ! -S /tmp/.X11-unix/X0 ] && [ "$i" -lt 150 ]; do
    sleep 0.1
    i=$((i + 1))
  done
fi
exec love "$@"
EOF
RUN chmod +x /usr/local/bin/love-run \
    && rm -rf /var/lib/apt/lists/* /usr/share/doc /usr/share/man /usr/share/locale/*

WORKDIR /app
CMD ["love-run", "/app"]
