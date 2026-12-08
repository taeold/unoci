FROM alpine:3.24

RUN apk add --no-cache \
    neovim \
    ncurses-terminfo-base \
    git \
    ripgrep \
    fd

RUN mkdir -p /root/.config/nvim && \
    printf '%s\n' \
      'vim.opt.number = true' \
      'vim.opt.relativenumber = true' \
      'vim.opt.termguicolors = true' \
      'vim.opt.mouse = "a"' \
      'vim.opt.expandtab = true' \
      'vim.opt.shiftwidth = 2' \
      'vim.opt.tabstop = 2' \
      'vim.opt.signcolumn = "yes"' \
      'vim.cmd("syntax on")' \
      > /root/.config/nvim/init.lua && \
    printf '%s\n' \
      '# Neovim on unkernel (Linux arm64 in your browser)' \
      '# Try :q to quit, i to insert, Esc to return to normal mode.' \
      '' \
      'def fib(n: int) -> int:' \
      '    a, b = 0, 1' \
      '    for _ in range(n):' \
      '        a, b = b, a + b' \
      '    return a' \
      '' \
      'print([fib(i) for i in range(10)])' \
      > /root/hello.py

WORKDIR /root
CMD ["nvim", "/root/hello.py"]
