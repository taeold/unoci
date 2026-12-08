FROM --platform=linux/arm64 nixos/nix:2.36.0@sha256:746280551ddc1c72177d1a597c05eacac86dfaa18d5d649bf86411278bcd5470 AS base

# Official nixos/nix has 69 layers and a 95k-file unpacked nixpkgs git tree (/nix/store/*-source).
# Strip that channel checkout plus locale/man/doc/exotic terminfo, then squash into one clean layer
# so it streams fast over unoci.dev while keeping the full Nix 2.36 toolchain + coreutils + git.
RUN set -e; \
    chmod -R u+w /nix/store /root /etc/nix 2>/dev/null || true; \
    rm -rf /nix/store/*-source /root/.nix-defexpr; \
    rm -rf /nix/store/*/share/locale /nix/store/*/share/doc /nix/store/*/share/man /nix/store/*/share/info; \
    for td in /nix/store/*/share/terminfo; do \
      [ -d "$td" ] || continue; \
      find "$td" -mindepth 2 \( -type f -o -type l \) \
        ! -name 'xterm*' ! -name 'linux*' ! -name 'vt100*' ! -name 'vt220*' \
        ! -name 'ansi*' ! -name 'dumb*' ! -name 'screen*' ! -name 'tmux*' -delete; \
      find "$td" -type d -empty -delete; \
    done; \
    rm -f /etc/nix/nix.conf; \
    printf '%s\n' \
      'experimental-features = nix-command flakes' \
      'sandbox = false' \
      'filter-syscalls = false' \
      'build-users-group =' \
      'trusted-public-keys = cache.nixos.org-1:6NCHdD59X431o0gWypbMrAURkbJ16ZPMQFGspcDShjY=' \
      > /etc/nix/nix.conf; \
    if [ ! -e /etc/os-release ]; then \
      printf '%s\n' \
        'NAME="NixOS"' \
        'ID=nixos' \
        'VERSION="2.36.0 (unoci)"' \
        'PRETTY_NAME="NixOS (Nix 2.36.0)"' \
        > /etc/os-release; \
    fi; \
    mkdir -p /tmp /var/tmp /usr/local /root/.local && chmod 1777 /tmp /var/tmp; \
    rm -rf /usr/local/bin /root/.local/bin; \
    ln -s /root/.nix-profile/bin /usr/local/bin; \
    ln -s /nix/var/nix/profiles/default/bin /root/.local/bin

FROM scratch
COPY --from=base / /
ENV USER=root \
    HOME=/root \
    PATH=/root/.nix-profile/bin:/nix/var/nix/profiles/default/bin:/nix/var/nix/profiles/default/sbin:/bin:/usr/bin \
    SSL_CERT_FILE=/nix/var/nix/profiles/default/etc/ssl/certs/ca-bundle.crt \
    GIT_SSL_CAINFO=/nix/var/nix/profiles/default/etc/ssl/certs/ca-bundle.crt \
    NIX_SSL_CERT_FILE=/nix/var/nix/profiles/default/etc/ssl/certs/ca-bundle.crt
WORKDIR /root
CMD ["/bin/sh"]
