import win32clipboard, win32con
win32clipboard.OpenClipboard()
try:
    raw = win32clipboard.GetClipboardData(win32con.CF_UNICODETEXT)
except:
    raw = win32clipboard.GetClipboardData(win32con.CF_TEXT).decode('latin1')
win32clipboard.CloseClipboard()
print("Clipboard Data:")
for ln in raw.split("\n")[:10]:
    print(repr(ln))
