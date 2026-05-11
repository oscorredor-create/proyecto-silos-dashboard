import win32com.client, pythoncom

pythoncom.CoInitialize()
sap = win32com.client.GetObject('SAPGUI')
sess = sap.GetScriptingEngine.Children(0).Children(0)
wnd = sess.findById('wnd[0]')

def dump(node, d=0):
    t = getattr(node, 'Type', '')
    st = getattr(node, 'SubType', '')
    name = getattr(node, 'Name', '')
    txt = getattr(node, 'Text', '')
    print(' ' * d + t + ' (' + st + ') ' + name + " -> " + txt[:20])
    children = getattr(node, 'Children', None)
    if children:
        for i in range(getattr(children, 'Count', 0)):
            dump(children(i), d + 2)

dump(wnd)
