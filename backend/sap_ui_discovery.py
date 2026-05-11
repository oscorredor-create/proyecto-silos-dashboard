import win32com.client
import pythoncom
import os
import time

def dump_sap_tree():
    pythoncom.CoInitialize()
    try:
        sap_gui = win32com.client.GetObject("SAPGUI")
        engine = sap_gui.GetScriptingEngine
        conn = engine.Children(0)
        session = conn.Children(0)
        
        # Navegar a MB52
        print("Navegando a MB52 para diagnóstico...")
        session.findById("wnd[0]/tbar[0]/okcd").Text = "/nMB52"
        session.findById("wnd[0]").sendVKey(0)
        time.sleep(3)
        
        wnd = session.findById("wnd[0]")
        log_file = "sap_ui_dump.txt"
        
        with open(log_file, "w", encoding="utf-8") as f:
            f.write(f"--- DUMP DE PANTALLA MB52: {wnd.Text} ---\n")
            f.write(f"ActiveWindow: {session.ActiveWindow.Id} | Title: {session.ActiveWindow.Text}\n\n")
            
            def walk(node, depth=0):
                try:
                    indent = "  " * depth
                    info = f"{indent}[ID: {node.Id}] | [TYPE: {node.Type}] | [TEXT: {getattr(node, 'Text', '')}]\n"
                    f.write(info)
                    if hasattr(node, "Children"):
                        for i in range(node.Children.Count):
                            walk(node.Children(i), depth + 1)
                except: pass
            
            walk(wnd)
        
        print(f"DUMP COMPLETADO: {os.path.abspath(log_file)}")
        return True
    except Exception as e:
        print(f"ERROR EN DUMP: {e}")
        return False
    finally:
        pythoncom.CoUninitialize()

if __name__ == "__main__":
    dump_sap_tree()
