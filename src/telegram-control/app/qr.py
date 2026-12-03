"""A QR code drawn in the console window, without Tk and without an image library.

Two rows of the code share one text line, drawn with half-block characters. With colours the
picture is black on white whatever the console looks like. Without them (a console that does not
obey colour sequences) the light modules are drawn with the text colour, which is right for the
usual light-on-dark console.

    print(render("tg://login?token=..."))
    modules("...")       -> the matrix of booleans, True is a dark module (for tests)
"""
import os

import qrcode

BORDER = 3
_RESET = "\x1b[0m"
_PLAIN = {(True, True): " ", (True, False): "▄", (False, True): "▀", (False, False): "█"}


def modules(text: str) -> list[list[bool]]:
    code = qrcode.QRCode(border=BORDER, error_correction=qrcode.constants.ERROR_CORRECT_L)
    code.add_data(text)
    code.make(fit=True)
    return [[bool(cell) for cell in row] for row in code.get_matrix()]


def render(text: str, colours: bool = True) -> str:
    matrix = modules(text)
    if len(matrix) % 2:
        matrix.append([False] * len(matrix[0]))
    lines = []
    for top, bottom in zip(matrix[0::2], matrix[1::2]):
        if colours:
            # 30/97 — black/bright white text; 40/107 — black/bright white background.
            lines.append("".join(f"\x1b[{30 if upper else 97};{40 if lower else 107}m▀"
                                 for upper, lower in zip(top, bottom)) + _RESET)
        else:
            lines.append("".join(_PLAIN[(upper, lower)] for upper, lower in zip(top, bottom)))
    return "\n".join(lines)


def enable_colours() -> bool:
    """Ask the Windows console to obey colour sequences. False means it cannot."""
    if os.name != "nt":
        return True
    import ctypes
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.GetStdHandle.restype = ctypes.c_void_p
    kernel32.GetConsoleMode.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32)]
    kernel32.SetConsoleMode.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
    handle = kernel32.GetStdHandle(-11)
    mode = ctypes.c_uint32()
    if not kernel32.GetConsoleMode(handle, ctypes.byref(mode)):
        return False
    return bool(kernel32.SetConsoleMode(handle, mode.value | 0x0004))
