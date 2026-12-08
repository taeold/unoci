"""
Transparent /dev/fb0 + Linux evdev bridge for unmodified Pygame scripts on unkernel.

Activates automatically when /dev/fb0 exists and UNPYGAME_FB != "0".
Uses SDL_VIDEODRIVER=dummy for zero-X11 offscreen rendering, blits BGRA pixels
directly to mmap'd /dev/fb0 on flip()/update(), and translates /dev/input/event*
keyboard + absolute tablet/mouse events into standard pygame events & state.
"""
import atexit
import fcntl
import glob
import mmap
import os
import struct
import sys

if os.environ.get("UNPYGAME_FB", "1") != "0" and os.path.exists("/dev/fb0"):
    os.environ.setdefault("SDL_VIDEODRIVER", "dummy")
    if os.path.exists("/dev/snd/pcmC0D0p"):
        os.environ.setdefault("SDL_AUDIODRIVER", "alsa")
    elif os.path.exists("/dev/dsp"):
        os.environ.setdefault("SDL_AUDIODRIVER", "dsp")
    else:
        os.environ.setdefault("SDL_AUDIODRIVER", "dummy")

    _FBIOGET_VSCREENINFO = 0x4600
    _FBIOPUT_VSCREENINFO = 0x4601
    _FBIOGET_FSCREENINFO = 0x4602

    _EV_SYN = 0
    _EV_KEY = 1
    _EV_REL = 2
    _EV_ABS = 3
    _REL_X = 0
    _REL_Y = 1
    _REL_WHEEL = 8
    _ABS_X = 0
    _ABS_Y = 1
    _ABS_MAX = 32767
    _BTN_LEFT = 272
    _BTN_RIGHT = 273
    _BTN_MIDDLE = 274

    _INPUT_EVENT_FMT = "<qqHHi"
    _INPUT_EVENT_SIZE = struct.calcsize(_INPUT_EVENT_FMT)

    _installed = False

    def _install_pygame_bridge():
        global _installed
        if _installed:
            return
        try:
            import pygame
        except Exception:
            return
        _installed = True

        # Linux evdev KEY_* -> (pygame.K_*, normal_char, shifted_char)
        KEYMAP = {
            1: (pygame.K_ESCAPE, "\x1b", "\x1b"),
            2: (pygame.K_1, "1", "!"), 3: (pygame.K_2, "2", "@"), 4: (pygame.K_3, "3", "#"),
            5: (pygame.K_4, "4", "$"), 6: (pygame.K_5, "5", "%"), 7: (pygame.K_6, "6", "^"),
            8: (pygame.K_7, "7", "&"), 9: (pygame.K_8, "8", "*"), 10: (pygame.K_9, "9", "("),
            11: (pygame.K_0, "0", ")"), 12: (pygame.K_MINUS, "-", "_"), 13: (pygame.K_EQUALS, "=", "+"),
            14: (pygame.K_BACKSPACE, "\x08", "\x08"), 15: (pygame.K_TAB, "\t", "\t"),
            16: (pygame.K_q, "q", "Q"), 17: (pygame.K_w, "w", "W"), 18: (pygame.K_e, "e", "E"),
            19: (pygame.K_r, "r", "R"), 20: (pygame.K_t, "t", "T"), 21: (pygame.K_y, "y", "Y"),
            22: (pygame.K_u, "u", "U"), 23: (pygame.K_i, "i", "I"), 24: (pygame.K_o, "o", "O"),
            25: (pygame.K_p, "p", "P"), 26: (pygame.K_LEFTBRACKET, "[", "{"), 27: (pygame.K_RIGHTBRACKET, "]", "}"),
            28: (pygame.K_RETURN, "\r", "\r"), 29: (pygame.K_LCTRL, "", ""),
            30: (pygame.K_a, "a", "A"), 31: (pygame.K_s, "s", "S"), 32: (pygame.K_d, "d", "D"),
            33: (pygame.K_f, "f", "F"), 34: (pygame.K_g, "g", "G"), 35: (pygame.K_h, "h", "H"),
            36: (pygame.K_j, "j", "J"), 37: (pygame.K_k, "k", "K"), 38: (pygame.K_l, "l", "L"),
            39: (pygame.K_SEMICOLON, ";", ":"), 40: (pygame.K_QUOTE, "'", '"'), 41: (pygame.K_BACKQUOTE, "`", "~"),
            42: (pygame.K_LSHIFT, "", ""), 43: (pygame.K_BACKSLASH, "\\", "|"),
            44: (pygame.K_z, "z", "Z"), 45: (pygame.K_x, "x", "X"), 46: (pygame.K_c, "c", "C"),
            47: (pygame.K_v, "v", "V"), 48: (pygame.K_b, "b", "B"), 49: (pygame.K_n, "n", "N"),
            50: (pygame.K_m, "m", "M"), 51: (pygame.K_COMMA, ",", "<"), 52: (pygame.K_PERIOD, ".", ">"),
            53: (pygame.K_SLASH, "/", "?"), 54: (pygame.K_RSHIFT, "", ""),
            56: (pygame.K_LALT, "", ""), 57: (pygame.K_SPACE, " ", " "), 58: (pygame.K_CAPSLOCK, "", ""),
            59: (pygame.K_F1, "", ""), 60: (pygame.K_F2, "", ""), 61: (pygame.K_F3, "", ""),
            62: (pygame.K_F4, "", ""), 63: (pygame.K_F5, "", ""), 64: (pygame.K_F6, "", ""),
            65: (pygame.K_F7, "", ""), 66: (pygame.K_F8, "", ""), 67: (pygame.K_F9, "", ""),
            68: (pygame.K_F10, "", ""), 87: (pygame.K_F11, "", ""), 88: (pygame.K_F12, "", ""),
            96: (pygame.K_KP_ENTER, "\r", "\r"), 97: (pygame.K_RCTRL, "", ""),
            100: (pygame.K_RALT, "", ""), 102: (pygame.K_HOME, "", ""),
            103: (pygame.K_UP, "", ""), 104: (pygame.K_PAGEUP, "", ""),
            105: (pygame.K_LEFT, "", ""), 106: (pygame.K_RIGHT, "", ""),
            107: (pygame.K_END, "", ""), 108: (pygame.K_DOWN, "", ""),
            109: (pygame.K_PAGEDOWN, "", ""), 110: (pygame.K_INSERT, "", ""),
            111: (pygame.K_DELETE, "", ""),
        }

        class _KeyState:
            __slots__ = ("_down",)
            def __init__(self, down):
                self._down = down
            def __getitem__(self, key):
                return key in self._down
            def __len__(self):
                return 512

        state = {
            "fb_fd": None,
            "fb_mm": None,
            "fb_w": 0,
            "fb_h": 0,
            "fb_stride": 0,
            "surf_w": 640,
            "surf_h": 480,
            "ev_fds": [],
            "keys_down": set(),
            "mouse_x": 320,
            "mouse_y": 240,
            "last_rel_x": 320,
            "last_rel_y": 240,
            "mouse_btns": [False, False, False],
            "mouse_visible": True,
            "key_repeat_delay": 0,
            "key_repeat_interval": 0,
            "abs_x": None,
            "abs_y": None,
            "abs_dirty": False,
        }

        def _close_devices():
            if state["fb_mm"] is not None:
                try:
                    state["fb_mm"].close()
                except Exception:
                    pass
                state["fb_mm"] = None
            if state["fb_fd"] is not None:
                try:
                    os.close(state["fb_fd"])
                except Exception:
                    pass
                state["fb_fd"] = None
            for fd in state["ev_fds"]:
                try:
                    os.close(fd)
                except Exception:
                    pass
            state["ev_fds"] = []

        atexit.register(_close_devices)

        def _open_evdev():
            if state["ev_fds"]:
                return
            for p in sorted(glob.glob("/dev/input/event*")):
                try:
                    fd = os.open(p, os.O_RDONLY | os.O_NONBLOCK)
                    state["ev_fds"].append(fd)
                except OSError:
                    pass

        def _open_fb(req_w, req_h):
            if state["fb_fd"] is not None and state["fb_w"] == req_w and state["fb_h"] == req_h:
                return
            if state["fb_mm"] is not None:
                try:
                    state["fb_mm"].close()
                except Exception:
                    pass
                state["fb_mm"] = None
            if state["fb_fd"] is None:
                state["fb_fd"] = os.open("/dev/fb0", os.O_RDWR)

            vinfo = bytearray(160)
            fcntl.ioctl(state["fb_fd"], _FBIOGET_VSCREENINFO, vinfo)
            if req_w > 0 and req_h > 0:
                struct.pack_into("<IIIII", vinfo, 0, req_w, req_h, req_w, req_h, 0)
                struct.pack_into("<I", vinfo, 24, 32)  # bits_per_pixel = 32
                try:
                    fcntl.ioctl(state["fb_fd"], _FBIOPUT_VSCREENINFO, vinfo)
                except OSError:
                    pass
                fcntl.ioctl(state["fb_fd"], _FBIOGET_VSCREENINFO, vinfo)

            xres, yres = struct.unpack_from("<II", vinfo, 0)
            finfo = bytearray(80)
            fcntl.ioctl(state["fb_fd"], _FBIOGET_FSCREENINFO, finfo)
            # fb_fix_screeninfo on 64-bit Linux: id[16], smem_start(8), smem_len(4), type(4), type_aux(4), visual(4), xpan(2), ypan(2), ywrap(2), pad(2), line_length(4) => offset 48
            smem_len = struct.unpack_from("<I", finfo, 24)[0]
            line_length = struct.unpack_from("<I", finfo, 48)[0]
            if line_length < xres * 4:
                line_length = xres * 4
            map_len = max(smem_len, line_length * yres)
            state["fb_w"] = xres
            state["fb_h"] = yres
            state["fb_stride"] = line_length
            state["fb_mm"] = mmap.mmap(state["fb_fd"], map_len, mmap.MAP_SHARED, mmap.PROT_READ | mmap.PROT_WRITE)

        def _get_mods():
            m = 0
            kd = state["keys_down"]
            if pygame.K_LSHIFT in kd: m |= pygame.KMOD_LSHIFT
            if pygame.K_RSHIFT in kd: m |= pygame.KMOD_RSHIFT
            if pygame.K_LCTRL in kd: m |= pygame.KMOD_LCTRL
            if pygame.K_RCTRL in kd: m |= pygame.KMOD_RCTRL
            if pygame.K_LALT in kd: m |= pygame.KMOD_LALT
            if pygame.K_RALT in kd: m |= pygame.KMOD_RALT
            return m

        def _pump_evdev():
            _open_evdev()
            if not state["ev_fds"]:
                return
            for fd in state["ev_fds"]:
                while True:
                    try:
                        chunk = os.read(fd, _INPUT_EVENT_SIZE * 32)
                    except BlockingIOError:
                        break
                    except OSError:
                        break
                    if not chunk:
                        break
                    n = len(chunk) // _INPUT_EVENT_SIZE
                    for i in range(n):
                        _, _, ev_type, code, val = struct.unpack_from(_INPUT_EVENT_FMT, chunk, i * _INPUT_EVENT_SIZE)
                        if ev_type == _EV_KEY:
                            if code in (_BTN_LEFT, _BTN_MIDDLE, _BTN_RIGHT):
                                btn = 1 if code == _BTN_LEFT else (2 if code == _BTN_MIDDLE else 3)
                                state["mouse_btns"][btn - 1] = bool(val)
                                et = pygame.MOUSEBUTTONDOWN if val else pygame.MOUSEBUTTONUP
                                pygame.event.post(pygame.event.Event(et, {
                                    "pos": (state["mouse_x"], state["mouse_y"]),
                                    "button": btn,
                                }))
                            elif code in KEYMAP:
                                pg_key, ch, sch = KEYMAP[code]
                                mod = _get_mods()
                                if val == 1 or (val == 2 and state["key_repeat_delay"] > 0):
                                    state["keys_down"].add(pg_key)
                                    u = sch if (mod & pygame.KMOD_SHIFT) else ch
                                    pygame.event.post(pygame.event.Event(pygame.KEYDOWN, {
                                        "key": pg_key, "mod": mod, "unicode": u, "scancode": code,
                                    }))
                                    if u and ord(u) >= 32 and not (mod & (pygame.KMOD_CTRL | pygame.KMOD_ALT)):
                                        pygame.event.post(pygame.event.Event(pygame.TEXTINPUT, {"text": u}))
                                elif val == 0:
                                    state["keys_down"].discard(pg_key)
                                    pygame.event.post(pygame.event.Event(pygame.KEYUP, {
                                        "key": pg_key, "mod": mod, "scancode": code,
                                    }))
                        elif ev_type == _EV_ABS:
                            if code == _ABS_X:
                                state["abs_x"] = val
                                state["abs_dirty"] = True
                            elif code == _ABS_Y:
                                state["abs_y"] = val
                                state["abs_dirty"] = True
                        elif ev_type == _EV_REL:
                            if code == _REL_X:
                                nx = max(0, min(state["surf_w"] - 1, state["mouse_x"] + val))
                                dx = nx - state["mouse_x"]
                                state["mouse_x"] = nx
                                if dx:
                                    pygame.event.post(pygame.event.Event(pygame.MOUSEMOTION, {
                                        "pos": (state["mouse_x"], state["mouse_y"]),
                                        "rel": (dx, 0),
                                        "buttons": tuple(state["mouse_btns"]),
                                    }))
                            elif code == _REL_Y:
                                ny = max(0, min(state["surf_h"] - 1, state["mouse_y"] + val))
                                dy = ny - state["mouse_y"]
                                state["mouse_y"] = ny
                                if dy:
                                    pygame.event.post(pygame.event.Event(pygame.MOUSEMOTION, {
                                        "pos": (state["mouse_x"], state["mouse_y"]),
                                        "rel": (0, dy),
                                        "buttons": tuple(state["mouse_btns"]),
                                    }))
                            elif code == _REL_WHEEL and val:
                                pygame.event.post(pygame.event.Event(pygame.MOUSEWHEEL, {"x": 0, "y": val}))
                        elif ev_type == _EV_SYN and state["abs_dirty"]:
                            state["abs_dirty"] = False
                            ox, oy = state["mouse_x"], state["mouse_y"]
                            if state["abs_x"] is not None:
                                state["mouse_x"] = max(0, min(state["surf_w"] - 1, int(state["abs_x"] * state["surf_w"] // (_ABS_MAX + 1))))
                            if state["abs_y"] is not None:
                                state["mouse_y"] = max(0, min(state["surf_h"] - 1, int(state["abs_y"] * state["surf_h"] // (_ABS_MAX + 1))))
                            dx, dy = state["mouse_x"] - ox, state["mouse_y"] - oy
                            if dx or dy:
                                pygame.event.post(pygame.event.Event(pygame.MOUSEMOTION, {
                                    "pos": (state["mouse_x"], state["mouse_y"]),
                                    "rel": (dx, dy),
                                    "buttons": tuple(state["mouse_btns"]),
                                }))

        def _blit_to_fb():
            mm = state["fb_mm"]
            if mm is None:
                return
            surf = pygame.display.get_surface()
            if surf is None:
                return
            sw, sh = surf.get_size()
            fw, fh, stride = state["fb_w"], state["fb_h"], state["fb_stride"]
            if surf.get_bitsize() not in (24, 32):
                surf = surf.convert(32)
            if sw != fw or sh != fh:
                surf = pygame.transform.scale(surf, (fw, fh))
            raw = pygame.image.tobytes(surf, "BGRA")
            row_bytes = fw * 4
            if stride == row_bytes:
                mm.seek(0)
                mm.write(raw)
            else:
                mv = memoryview(raw)
                for y in range(fh):
                    mm.seek(y * stride)
                    mm.write(mv[y * row_bytes:(y + 1) * row_bytes])

        _orig_set_mode = pygame.display.set_mode
        _orig_flip = pygame.display.flip
        _orig_update = pygame.display.update
        _orig_display_quit = pygame.display.quit
        _orig_quit = pygame.quit
        _orig_event_get = pygame.event.get
        _orig_event_poll = pygame.event.poll
        _orig_event_pump = pygame.event.pump
        _orig_event_wait = pygame.event.wait
        _orig_event_peek = pygame.event.peek
        _orig_event_clear = pygame.event.clear

        def _set_mode(size=(640, 480), flags=0, depth=0, display=0, vsync=0):
            w, h = size if (size and size[0] > 0 and size[1] > 0) else (640, 480)
            w, h = int(w), int(h)
            state["surf_w"], state["surf_h"] = w, h
            state["mouse_x"], state["mouse_y"] = w // 2, h // 2
            _open_fb(w, h)
            _open_evdev()
            # Keep safe depth (e.g. 8-bit paletted examples work fine on dummy) while stripping unsupported HW/GL/fullscreen flags
            safe_flags = flags & (pygame.SRCALPHA | pygame.HWPALETTE)
            return _orig_set_mode((w, h), safe_flags, depth if depth in (0, 8, 16, 24, 32) else 0)

        def _flip():
            _pump_evdev()
            _orig_flip()
            _blit_to_fb()

        def _update(*args, **kwargs):
            _pump_evdev()
            _orig_update(*args, **kwargs)
            _blit_to_fb()

        def _display_quit():
            _close_devices()
            _orig_display_quit()

        def _quit():
            _close_devices()
            _orig_quit()

        def _event_get(*args, **kwargs):
            _pump_evdev()
            return _orig_event_get(*args, **kwargs)

        def _event_poll():
            _pump_evdev()
            return _orig_event_poll()

        def _event_pump():
            _pump_evdev()
            return _orig_event_pump()

        def _event_wait(*args, **kwargs):
            _pump_evdev()
            return _orig_event_wait(*args, **kwargs)

        def _event_peek(*args, **kwargs):
            _pump_evdev()
            return _orig_event_peek(*args, **kwargs)

        def _event_clear(*args, **kwargs):
            _pump_evdev()
            return _orig_event_clear(*args, **kwargs)

        def _key_get_pressed():
            _pump_evdev()
            return _KeyState(state["keys_down"])

        def _key_set_repeat(delay=0, interval=0):
            state["key_repeat_delay"] = int(delay or 0)
            state["key_repeat_interval"] = int(interval or delay or 0)

        def _key_get_repeat():
            return (state["key_repeat_delay"], state["key_repeat_interval"])

        def _mouse_get_pos():
            _pump_evdev()
            return (state["mouse_x"], state["mouse_y"])

        def _mouse_set_pos(pos, y=None):
            if y is not None:
                nx, ny = int(pos), int(y)
            else:
                nx, ny = int(pos[0]), int(pos[1])
            state["mouse_x"] = max(0, min(state["surf_w"] - 1, nx))
            state["mouse_y"] = max(0, min(state["surf_h"] - 1, ny))

        def _mouse_set_visible(val):
            prev = state["mouse_visible"]
            state["mouse_visible"] = bool(val)
            return prev

        def _mouse_get_visible():
            return state["mouse_visible"]

        def _mouse_get_rel():
            _pump_evdev()
            dx = state["mouse_x"] - state["last_rel_x"]
            dy = state["mouse_y"] - state["last_rel_y"]
            state["last_rel_x"] = state["mouse_x"]
            state["last_rel_y"] = state["mouse_y"]
            return (dx, dy)

        def _mouse_get_pressed(num_buttons=3):
            _pump_evdev()
            if num_buttons == 5:
                return (state["mouse_btns"][0], state["mouse_btns"][1], state["mouse_btns"][2], False, False)
            return tuple(state["mouse_btns"])

        def _list_modes(depth=0, flags=0, display=0):
            return [(1280, 720), (1024, 768), (800, 600), (640, 480), (320, 240)]

        def _get_desktop_sizes():
            return [(state["fb_w"] or 640, state["fb_h"] or 480)]

        pygame.display.set_mode = _set_mode
        pygame.display.flip = _flip
        pygame.display.update = _update
        pygame.display.quit = _display_quit
        pygame.display.list_modes = _list_modes
        pygame.display.get_desktop_sizes = _get_desktop_sizes
        pygame.quit = _quit
        pygame.event.get = _event_get
        pygame.event.poll = _event_poll
        pygame.event.pump = _event_pump
        pygame.event.wait = _event_wait
        pygame.event.peek = _event_peek
        pygame.event.clear = _event_clear
        pygame.key.get_pressed = _key_get_pressed
        pygame.key.set_repeat = _key_set_repeat
        pygame.key.get_repeat = _key_get_repeat
        pygame.mouse.get_pos = _mouse_get_pos
        pygame.mouse.set_pos = _mouse_set_pos
        pygame.mouse.set_visible = _mouse_set_visible
        pygame.mouse.get_visible = _mouse_get_visible
        pygame.mouse.get_rel = _mouse_get_rel
        pygame.mouse.get_pressed = _mouse_get_pressed

    # Hook lazily via import finder so non-pygame scripts pay zero startup cost
    import importlib.abc

    class _PygameImportHook(importlib.abc.MetaPathFinder):
        def find_spec(self, fullname, path, target=None):
            if fullname == "pygame":
                sys.meta_path.remove(self)
                spec = importlib.util.find_spec("pygame")
                if spec and spec.loader:
                    orig_exec = spec.loader.exec_module
                    def wrapped_exec(module):
                        orig_exec(module)
                        _install_pygame_bridge()
                    spec.loader.exec_module = wrapped_exec
                return spec
            return None

    import importlib.util
    sys.meta_path.insert(0, _PygameImportHook())
