FROM alpine:3.24 AS build

RUN apk add --no-cache build-base curl

WORKDIR /src
RUN curl -fsSL -o /src/vitetris.tar.gz https://github.com/vicgeralds/vitetris/archive/refs/tags/v0.59.1.tar.gz && \
    echo "699443df03c8d4bf2051838c1015da72039bbbdd0ab0eede891c59c840bdf58d  /src/vitetris.tar.gz" | sha256sum -c - && \
    tar -xzf /src/vitetris.tar.gz && \
    cd vitetris-0.59.1 && \
    ./configure --prefix=/usr/local xlib=no joystick=no network=no CFLAGS="-O2 -Wno-implicit-int -Wno-implicit-function-declaration" && \
    make -j"$(nproc)" && \
    install -Dm755 tetris /out/usr/local/bin/tetris

RUN curl -fsSL -o /src/2048.c https://raw.githubusercontent.com/mevdschee/2048.c/90343eb209e84fa9687d596f5d5eecfdf7d4df51/2048.c && \
    echo "90f794c675a696aa10980dd120d1f0503ee4ed33a61fef92c7df8f443f5b18a8  /src/2048.c" | sha256sum -c - && \
    gcc -O2 -Wall -o /out/usr/local/bin/2048 /src/2048.c

FROM alpine:3.24

RUN apk add --no-cache nethack ncurses-terminfo-base

COPY --from=build /out/ /

RUN printf '%s\n' \
      '#!/bin/sh' \
      'while true; do' \
      '  clear' \
      '  printf "\n  \033[1mARCADE\033[0m  (Linux arm64)\n\n"' \
      '  printf "    1) \033[36mtetris\033[0m   classic block stacker (arrows, space=drop, q=quit)\n"' \
      '  printf "    2) \033[33m2048\033[0m     sliding tile puzzle (arrows, q=quit)\n"' \
      '  printf "    3) \033[32mnethack\033[0m  roguelike dungeon crawler (hjkl, #quit to exit)\n"' \
      '  printf "    q) shell\n\n"' \
      '  printf "  pick [1-3, q]: "' \
      '  read -r choice || exit 0' \
      '  case "$choice" in' \
      '    1|tetris)  /usr/local/bin/tetris ;;' \
      '    2|2048)    /usr/local/bin/2048 ;;' \
      '    3|nethack) /usr/bin/nethack ;;' \
      '    q|Q)       clear; exit 0 ;;' \
      '  esac' \
      'done' \
      > /usr/local/bin/arcade && \
    chmod 0755 /usr/local/bin/arcade

WORKDIR /root
CMD ["/usr/local/bin/arcade"]
