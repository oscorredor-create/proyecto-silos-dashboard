import os
import threading
from flask import Flask, jsonify, request, send_from_directory, make_response
from flask_cors import CORS
import win32com.client
import win32clipboard
import win32con
import pythoncom
import time
import traceback
import json
from datetime import datetime

# --- VERSIÓN V20.1 (LISTA ABAP — PORTAPAPELES DIRECTO, LOCK CONCURRENTE) ---
# MB52 con exportación %pc, parser de formato | , mutex para evitar carreras.

# Lock global para serializar acceso a SAP (un solo robot a la vez)
_sap_lock = threading.Lock()

LOG_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "robot_debug.log")
IWBK_CACHE_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "iwbk_snapshot.json")

def debug_log(msg):
    try:
        ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]
        line = f"[{ts}] {msg}\n"
        with open(LOG_FILE, "a", encoding="utf-8") as f: f.write(line)
        print(f"  [LOG] {msg}")
    except: pass

def unify_error(e, module="GENERAL"):
    tb = traceback.extract_tb(e.__traceback__)
    relevant_frame = next((f for f in reversed(tb) if "sap_rpa_server" in f.filename.lower()), tb[-1] if tb else None)
    error_loc = f"Linea {relevant_frame.lineno} en {relevant_frame.name}" if relevant_frame else "Localización desconocida"
    debug_log(f"\n[!!!] ERROR CRÍTICO [{module}] @ {error_loc}: {str(e)}")
    return {"success": False, "error": f"[{module}] {str(e)}", "debug_trace": f"UBICACIÓN: {error_loc}", "rpa_version": "V19.2-SUPREME"}

root_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
app = Flask(__name__, static_folder=root_dir, template_folder=root_dir)
CORS(app)

@app.after_request
def add_cors_headers(response):
    response.headers.add('Access-Control-Allow-Private-Network', 'true')
    return response

current_status = {"progress": 0, "message": "Esperando inicio...", "active": False}

def update_status(progress, message, active=True):
    global current_status
    current_status.update({"progress": progress, "message": message, "active": active})
    print(f"  [STATUS] {progress}% - {message}")
    try:
        with open(LOG_FILE, "a", encoding="utf-8") as f: f.write(f"[{time.strftime('%H:%M:%S')}] {progress}%: {message}\n")
    except: pass

@app.route('/api/status', methods=['GET', 'OPTIONS'])
def get_status():
    debug_log(f"[API] Solicitud de status recibida: {request.method}")
    if request.method == 'OPTIONS':
        response = make_response()
        response.headers.add('Access-Control-Allow-Origin', '*')
        response.headers.add('Access-Control-Allow-Private-Network', 'true')
        response.headers.add('Access-Control-Allow-Methods', 'GET, OPTIONS')
        return response
    return jsonify(current_status)

# --- UTILIDADES SAP ---
def connect_to_sap():
    pythoncom.CoInitialize() 
    try:
        sap_gui = win32com.client.GetObject("SAPGUI")
        engine = sap_gui.GetScriptingEngine
        for conn_idx in range(engine.Children.Count):
            conn = engine.Children(conn_idx)
            for sess_idx in range(conn.Children.Count):
                session = conn.Children(sess_idx)
                if session.ActiveWindow: return session, None
        return engine.Children(0).Children(0), None
    except Exception as e: return None, f"SAP no encontrado: {str(e)}"

def safe_vkey(wnd, vkey, delay=1.0):
    try:
        wnd.sendVKey(vkey)
        time.sleep(delay)
        return True
    except: return False

def find_alv_grid(node):
    candidates = []
    def _collect(n):
        try:
            t = getattr(n, "Type", "")
            if t in ["GuiGridView", "GuiTableControl"] or (t == "GuiShell" and getattr(n, "SubType", "") == "GridView"):
                candidates.append((getattr(n, "RowCount", 0), n))
            if hasattr(n, "Children"):
                for i in range(n.Children.Count): _collect(n.Children(i))
        except: pass
    _collect(node)
    if not candidates: return None
    candidates.sort(key=lambda x: x[0], reverse=True)
    return candidates[0][1]

def find_all_alv_grids(node):
    grids = []
    def _collect(n):
        try:
            t = getattr(n, "Type", "")
            if t in ["GuiGridView", "GuiTableControl"] or (t == "GuiShell" and getattr(n, "SubType", "") == "GridView"):
                grids.append(n)
            if hasattr(n, "Children"):
                for i in range(n.Children.Count): _collect(n.Children(i))
        except: pass
    _collect(node)
    return grids

def find_text_recursive_obj(node, keyword):
    try:
        try:
            if hasattr(node, "Text"):
                text = str(node.Text).lower()
                if keyword.lower() in text: return node
        except: pass
        try:
            if hasattr(node, "Children"):
                for i in range(node.Children.Count):
                    r = find_text_recursive_obj(node.Children(i), keyword)
                    if r: return r
        except: pass
    except: pass
    return None

def find_button_recursive(node, keyword):
    try:
        if node.Type == "GuiButton":
            text = str(getattr(node, "Text", "")).lower()
            tooltip = str(getattr(node, "Tooltip", "")).lower()
            if keyword.lower() in text or keyword.lower() in tooltip: return node
        if hasattr(node, "Children"):
            for i in range(node.Children.Count):
                r = find_button_recursive(node.Children(i), keyword)
                if r: return r
    except: pass
    return None

def set_clipboard_text(text):
    try:
        win32clipboard.OpenClipboard()
        win32clipboard.EmptyClipboard()
        win32clipboard.SetClipboardData(win32con.CF_UNICODETEXT, text)
        win32clipboard.CloseClipboard()
    except:
        try: win32clipboard.CloseClipboard()
        except: pass

# --- API ROUTES ---
@app.route('/api/pm/iwbk', methods=['POST'])
def get_iwbk():
    debug_log("[API] Solicitud IWBK recibida.")
    body = request.get_json(force=True) or {}
    return jsonify(extract_iwbk_data(body.get('orders', [])))

# ─────────────────────────────────────────────────────────────────────────────
# ENDPOINTS DE PERSISTENCIA Y CRUCE (MIGRADOS DE V16)
# ─────────────────────────────────────────────────────────────────────────────

@app.route('/api/pm/save-iwbk', methods=['POST'])
def save_iwbk_snapshot():
    try:
        body = request.get_json(force=True) or {}
        data    = body.get('data', [])
        columns = body.get('columns', [])
        if not data:
            return jsonify({"success": False, "error": "No se recibieron datos para guardar."})
        snapshot = {
            "saved_at": datetime.now().isoformat(),
            "total": len(data),
            "columns": columns,
            "data": data
        }
        with open(IWBK_CACHE_FILE, 'w', encoding='utf-8') as f:
            json.dump(snapshot, f, ensure_ascii=False, indent=2)
        debug_log(f"[IWBK-CACHE] Snapshot guardado: {len(data)} registros")
        return jsonify({"success": True, "message": f"{len(data)} registros IWBK guardados en disco.", "saved_at": snapshot['saved_at']})
    except Exception as e:
        return jsonify(unify_error(e, "SAVE-IWBK"))

@app.route('/api/pm/iwbk-snapshot', methods=['GET'])
def get_iwbk_snapshot():
    try:
        if not os.path.exists(IWBK_CACHE_FILE):
            return jsonify({"success": False, "error": "No hay snapshot guardado. Extrae IWBK primero."})
        with open(IWBK_CACHE_FILE, 'r', encoding='utf-8') as f:
            snapshot = json.load(f)
        return jsonify({"success": True, **snapshot})
    except Exception as e:
        return jsonify(unify_error(e, "GET-IWBK-SNAPSHOT"))

@app.route('/api/pm/match-iwbk-mb52', methods=['POST'])
def match_iwbk_mb52():
    try:
        body = request.get_json(force=True) or {}
        mb52_data = body.get('mb52_data', [])
        if not os.path.exists(IWBK_CACHE_FILE):
            return jsonify({"success": False, "error": "No hay snapshot IWBK guardado. Ejecuta IWBK primero y guarda el snapshot."})
        with open(IWBK_CACHE_FILE, 'r', encoding='utf-8') as f:
            snapshot = json.load(f)
        iwbk_data = snapshot.get('data', [])
        if not iwbk_data: return jsonify({"success": False, "error": "El snapshot IWBK está vacío."})
        if not mb52_data: return jsonify({"success": False, "error": "No se recibieron datos MB52 para el cruce."})

        mb52_idx = {}
        for row in mb52_data:
            matnr = str(row.get('MATNR', '')).strip().lstrip('0')
            if matnr: mb52_idx.setdefault(matnr, []).append(row)

        matched = []; unmatched_iwbk = []
        stats = {"total_iwbk": len(iwbk_data), "total_mb52": len(mb52_data), "matched": 0, "unmatched": 0, "stock_ok": 0, "stock_nok": 0}

        for irow in iwbk_data:
            matnr_key = str(irow.get('MATNR', '')).strip().lstrip('0')
            mb52_rows = mb52_idx.get(matnr_key, [])
            if not mb52_rows:
                enriched = dict(irow)
                enriched.update({'_MATCH_STATUS': 'NO_ENCONTRADO_MB52', 'LABST_MB52': '0', 'SALK3_MB52': '0', 'LGORT_MB52': '', 'WERKS_MB52': '', 'MEINS_MB52': '', 'STOCK_OK': False, 'STOCK_DELTA': ''})
                unmatched_iwbk.append(enriched)
                stats['unmatched'] += 1; stats['stock_nok'] += 1
                continue

            total_labst = sum(parse_qty_finance(r.get('LABST', 0)) for r in mb52_rows)
            total_salk3 = sum(parse_qty_finance(r.get('SALK3', 0)) for r in mb52_rows)
            maktx_mb52 = next((r.get('MAKTX', '') for r in mb52_rows if r.get('MAKTX')), '')
            lgort_list = ', '.join(set(str(r.get('LGORT','')) for r in mb52_rows if r.get('LGORT')))
            werks = next((r.get('WERKS','') for r in mb52_rows if r.get('WERKS')), '')
            meins = next((r.get('MEINS','') for r in mb52_rows if r.get('MEINS')), '')
            bdmng = parse_qty_finance(irow.get('BDMNG', 0))
            stock_ok = total_labst >= bdmng if bdmng > 0 else (total_labst > 0)

            enriched = dict(irow)
            enriched.update({'_MATCH_STATUS': 'ENCONTRADO', 'LABST_MB52': str(round(total_labst, 3)).replace('.', ','), 'SALK3_MB52': str(round(total_salk3, 2)).replace('.', ','), 'LGORT_MB52': lgort_list, 'WERKS_MB52': werks, 'MEINS_MB52': meins, 'STOCK_OK': stock_ok, 'STOCK_DELTA': str(round(total_labst - bdmng, 3)).replace('.', ',')})
            if not enriched.get('MAKTX') and maktx_mb52: enriched['MAKTX'] = maktx_mb52
            matched.append(enriched)
            stats['matched'] += 1
            if stock_ok: stats['stock_ok'] += 1
            else: stats['stock_nok'] += 1

        all_result = matched + unmatched_iwbk
        base_cols = snapshot.get('columns', [])
        extra_cols = ['_MATCH_STATUS', 'LABST_MB52', 'SALK3_MB52', 'LGORT_MB52', 'WERKS_MB52', 'MEINS_MB52', 'STOCK_OK', 'STOCK_DELTA']
        result_cols = base_cols + [c for c in extra_cols if c not in base_cols]
        return jsonify({"success": True, "data": all_result, "columns": result_cols, "stats": stats})
    except Exception as e:
        return jsonify(unify_error(e, "MATCH-IWBK-MB52"))

def parse_qty_finance(val):
    try:
        v = str(val).strip().replace(' ', '')
        if ',' in v and '.' in v: v = v.replace('.', '').replace(',', '.')
        elif ',' in v: v = v.replace(',', '.')
        return float(v)
    except: return 0.0

@app.route('/api/pm/mb52', methods=['POST'])
def get_mb52():
    debug_log("[API] Solicitud MB52 recibida.")
    body = request.get_json(force=True) or {}
    if not _sap_lock.acquire(blocking=False):
        return jsonify({"success": False, "error": "Robot SAP ocupado. Intente en unos segundos."})
    try:
        return jsonify(extract_mb52_data(body.get('materials', [])))
    finally:
        _sap_lock.release()

@app.route('/api/pm/avisos', methods=['GET'])
def get_avisos():
    debug_log("[API] Solicitud Avisos recibida.")
    return jsonify(extract_generic_data("IW28", "Avisos"))

@app.route('/api/pm/ordenes', methods=['GET'])
def get_ordenes():
    debug_log("[API] Solicitud Órdenes recibida.")
    return jsonify(extract_generic_data("IW38", "Ordenes"))

@app.route('/api/pm/costos', methods=['GET'])
def get_costos():
    debug_log("[API] Solicitud Costos recibida.")
    variante = request.args.get('variante', 'PM')
    periodo = request.args.get('periodo', '')
    ejercicio = request.args.get('ejercicio', '')
    fecha_valor = request.args.get('fechaValor', '')
    fast_sync = request.args.get('fast_sync', 'false').lower() == 'true'
    return jsonify(extract_costos_data(variante, periodo, ejercicio, fecha_valor, fast_sync))

@app.route('/api/pm/kob1', methods=['GET', 'POST'])
def get_kob1():
    print(f"  [DEBUG] Hit /api/pm/kob1 - Method: {request.method}")
    if request.method == 'GET':
        fecha_desde = request.args.get('fechaDesde', '')
        fecha_hasta = request.args.get('fechaHasta', '')
    else:
        body = request.get_json(force=True) or {}
        fecha_desde = body.get('fechaDesde', '')
        fecha_hasta = body.get('fechaHasta', '')
        
    update_status(0, f"Iniciando KOB1 ({fecha_desde} - {fecha_hasta})...", True)
    response = extract_kob1_data(fecha_desde, fecha_hasta)
    return jsonify(response)

@app.route('/')
def index():
    print(f"  [DEBUG] Sirviendo index.html a {request.remote_addr}")
    return send_from_directory(root_dir, 'index.html')

@app.route('/<path:path>')
def serve_static(path): return send_from_directory(root_dir, path)

# --- LÓGICA GENÉRICA ---
def extract_generic_data(tx, label):
    pythoncom.CoInitialize()
    try:
        session, error = connect_to_sap()
        if error: return {"success": False, "error": error}
        wnd = session.findById("wnd[0]")
        update_status(10, f"Navegando a {tx}...")
        wnd.findById("tbar[0]/okcd").Text = f"/n{tx}"
        wnd.sendVKey(0); time.sleep(2)
        wnd = session.ActiveWindow
        if tx == "IW28":
            try:
                wnd.findById("usr/ctxtDATUV").Text = "01.01.2026"
                wnd.findById("usr/ctxtDATUB").Text = "31.12.2026"
                wnd.findById("usr/ctxtVARIANT").Text = "/OPERACIONES"
            except: pass
        wnd.sendVKey(8)
        grid = None
        for _ in range(40):
            time.sleep(1); grid = find_alv_grid(session.findById("wnd[0]"))
            if grid: break
        if not grid: return {"success": False, "error": f"No ALV en {tx}"}
        data = []; cols = list(grid.ColumnOrder)[:15]
        for i in range(grid.RowCount):
            if i % 40 == 0: grid.firstVisibleRow = i
            data.append({c: str(grid.GetCellValue(i, c)).strip() for c in cols})
        return {"success": True, "data": data, "columns": cols}
    except Exception as e: return unify_error(e, label)
    finally: pythoncom.CoUninitialize()

def extract_costos_data(variante, periodo, ejercicio, fecha_valor, fast_sync=False):
    pythoncom.CoInitialize()
    try:
        session, error = connect_to_sap()
        if error: return {"success": False, "error": error}
        wnd = session.findById("wnd[0]")
        
        # Detectar pantalla actual para Fast Sync
        title = str(getattr(session.ActiveWindow, "Text", "")).lower()
        in_report = any(word in title for word in ["detall", "lista b", "estadst", "lst."])
        is_selection = any(word in title for word in ["mantenimiento", "liquidaci", "selecci"])

        if fast_sync and (in_report or is_selection):
            update_status(10, f"Sincronización Rápida detectada en: {title}")
            if is_selection:
                update_status(20, "Ejecutando pantalla actual (F8)...")
                session.ActiveWindow.sendVKey(8); time.sleep(2)
            # Si ya está en el reporte, saltamos directo a la extracción
        else:
            update_status(5, "Navegando a ZCO09_KO8G...")
            wnd.findById("tbar[0]/okcd").Text = "/nZCO09_KO8G"
            wnd.sendVKey(0); time.sleep(2)
            wnd = session.ActiveWindow
            
            update_status(15, "Configurando variante y filtros...")
            try:
                v_field = find_by_name_recursive(wnd, "CODIA-VARIANT")
                if v_field:
                    v_field.Text = variante
                    wnd.sendVKey(0); time.sleep(1)
            except: pass

            # Mapeo de campos ZCO09
            for fid, val in [("usr/ctxtLKO74-PERIO", periodo), ("usr/ctxtLKO74-BUPERIO", periodo), 
                             ("usr/txtLKO74-GJAHR", ejercicio), ("usr/ctxtLKO74-BZDAT", fecha_valor)]:
                if not val: continue
                try: wnd.findById(fid).Text = val
                except:
                    f = find_by_name_recursive(wnd, fid.split('/')[-1])
                    if f: f.Text = val

            update_status(30, "Ejecutando ZCO09_KO8G (F8)...")
            wnd.sendVKey(8)
        
        # Esperar resultados y manejar popups
        time.sleep(3)
        _flush_sap_popups(session)
        
        update_status(60, "Analizando pantalla de resultados...")
        res_wnd = session.ActiveWindow
        all_grids = find_all_alv_grids(res_wnd)
        
        treatment_msg = ""
        try:
            def get_text_message(n):
                try:
                    t_type = getattr(n, "Type", "")
                    t_text = str(getattr(n, "Text", "")).strip()
                    # Buscar patrones comunes de mensajes en ZCO09
                    low_text = t_text.lower()
                    if "tratamiento" in low_text or "cerrado con errores" in low_text or "éxito" in low_text:
                        return t_text
                    
                    if hasattr(n, "Children"):
                        for i in range(n.Children.Count):
                            res = get_text_message(n.Children(i))
                            if res: return res
                except: pass
                return ""
            treatment_msg = get_text_message(res_wnd)
            # Fallback a barra de estado si no se encontró en pantalla
            if not treatment_msg:
                try: treatment_msg = session.findById("wnd[0]/sbar").Text
                except: pass
        except: pass

        is_sap_error = any(w in treatment_msg.lower() for w in ["error", "fallo", "incorrecto"])

        if all_grids:
            data = []
            for g_idx, grid in enumerate(all_grids):
                try:
                    g_type = getattr(grid, "Type", "")
                    row_count = grid.RowCount
                    if g_type == "GuiTableControl":
                        cols = [grid.Columns.Item(c).Name for c in range(grid.Columns.Count)]
                        for i in range(row_count):
                            row = {"_SECCION": f"Tabla {g_idx+1}"}
                            for c in cols: row[c] = str(grid.GetCell(i, c).Text).strip()
                            if any(v for k,v in row.items() if k != "_SECCION"): data.append(row)
                    else:
                        cols = list(grid.ColumnOrder) # Extraer TODAS las columnas
                        for i in range(row_count):
                            if i % 30 == 0: grid.firstVisibleRow = i # Scrolling más frecuente
                            row = {"_SECCION": f"Tabla {g_idx+1}"}
                            for c in cols: row[c] = str(grid.GetCellValue(i, c)).strip()
                            data.append(row)
                except: pass
            
            all_cols = ["_SECCION"] + list(set(k for r in data for k in r.keys() if k != "_SECCION"))
            update_status(100, f"Extracción finalizada: {len(data)} registros.", False)
            return {"success": True, "data": data, "columns": all_cols, "message": treatment_msg, "sap_error": is_sap_error}
        
        return {"success": True, "data": [], "columns": [], "message": treatment_msg or "No se encontraron tablas de datos.", "sap_error": is_sap_error}
    except Exception as e: return unify_error(e, "COSTOS")
    finally: pythoncom.CoUninitialize()

def find_by_name_recursive(node, target_name):
    try:
        name = str(getattr(node, "Name", ""))
        t = node.Type
        input_types = ["GuiTextField", "GuiCTextField", "GuiComboBox", "GuiCheckBox", "GuiRadioButton"]
        if target_name in name and t in input_types: return node
        if hasattr(node, "Children"):
            for i in range(node.Children.Count):
                found = find_by_name_recursive(node.Children(i), target_name)
                if found: return found
    except: pass
    return None

def find_field_by_label(session, label_text):
    try:
        wnd = session.findById("wnd[0]")
        usr = wnd.findById("usr")
        def find_lbl_rec(node):
            try:
                if node.Type == "GuiLabel" and label_text.lower() in node.Text.lower(): return node
                if hasattr(node, "Children"):
                    for i in range(node.Children.Count):
                        res = find_lbl_rec(node.Children(i))
                        if res: return res
            except: pass
            return None
        lbl = find_lbl_rec(usr)
        if lbl:
            target_top = lbl.Top
            def find_field_near(node):
                try:
                    if node.Type in ["GuiTextField", "GuiCTextField"] and abs(node.Top - target_top) < 5 and node.Left > lbl.Left: return node
                    if hasattr(node, "Children"):
                        for i in range(node.Children.Count):
                            res = find_field_near(node.Children(i))
                            if res: return res
                except: pass
                return None
            return find_field_near(usr)
    except: pass
    return None

def extract_kob1_data(fecha_desde, fecha_hasta):
    pythoncom.CoInitialize()
    try:
        session, error = connect_to_sap()
        if error: return {"success": False, "error": error}
        
        update_status(5, "Navegando a KOB1...")
        _flush_sap_popups(session)
        
        try: session.StartTransaction("KOB1")
        except:
            session.findById("wnd[0]/tbar[0]/okcd").Text = "/nKOB1"
            session.findById("wnd[0]").sendVKey(0)
            
        time.sleep(3.0)
        wnd = session.ActiveWindow

        update_status(10, "Configurando Sociedad CO y Fechas...")
        
        kokrs_set = False
        for fid in ["usr/ctxtKOKRS", "usr/ctxtP_KOKRS", "usr/ctxtKOB1-KOKRS"]:
            try:
                f = wnd.findById(fid)
                if f:
                    f.Text = "1000"
                    kokrs_set = True
                    break
            except: pass
            
        if not kokrs_set:
            f = find_by_name_recursive(wnd, "KOKRS")
            if f: f.Text = "1000"
            
        if fecha_desde and fecha_hasta:
            budat_set = False
            for fid_low, fid_high in [
                ("usr/ctxtR_BUDAT-LOW", "usr/ctxtR_BUDAT-HIGH"),
                ("usr/ctxtBUDAT-LOW", "usr/ctxtBUDAT-HIGH"),
                ("usr/ctxtP_BUDAT-LOW", "usr/ctxtP_BUDAT-HIGH")
            ]:
                try:
                    f_low = wnd.findById(fid_low)
                    f_high = wnd.findById(fid_high)
                    if f_low and f_high:
                        f_low.Text = fecha_desde
                        f_high.Text = fecha_hasta
                        budat_set = True
                        break
                except: pass
            
            if not budat_set:
                try:
                    f_low = find_by_name_recursive(wnd, "BUDAT-LOW") or find_by_name_recursive(wnd, "BUDAT_LOW")
                    f_high = find_by_name_recursive(wnd, "BUDAT-HIGH") or find_by_name_recursive(wnd, "BUDAT_HIGH")
                    if f_low: f_low.Text = fecha_desde
                    if f_high: f_high.Text = fecha_hasta
                except: pass
                
        update_status(15, "Configurando variante /ACL1...")
        for v_id in ["usr/ctxtP_VARI", "usr/ctxtVARIANT", "usr/ctxtALV_VARIANT"]:
            try:
                v = wnd.findById(v_id)
                if v:
                    v.Text = "/ACL1"
                    break
            except: pass

        update_status(25, "Inyectando órdenes desde el portapapeles...")
        multisel_opened = False
        btn_patterns = ["usr/btn%_AUFNR_%_APP_%-VALU_PUSH", "usr/btn%_AUFNR_%_APP_%-ACON", "usr/btn%_AUFNR_%_APP_%"]
        for pat in btn_patterns:
            try:
                btn = wnd.findById(pat)
                if btn:
                    btn.press()
                    multisel_opened = True
                    break
            except: pass

        if not multisel_opened:
            for fid in ["usr/ctxtAUFNR-LOW", "usr/ctxtAUFNR_LOW", "usr/ctxtAUFNR"]:
                try:
                    f = wnd.findById(fid)
                    if f:
                        f.setFocus()
                        wnd.sendVKey(71)
                        multisel_opened = True
                        break
                except: pass

        if multisel_opened and session.Children.Count > 1:
            popup = session.findById("wnd[1]")
            time.sleep(0.5)
            try: popup.sendVKey(24) 
            except: pass
            time.sleep(0.5)
            try: popup.sendVKey(8)   
            except: 
                try: popup.sendVKey(0) 
                except: pass
            time.sleep(1)
        else:
            update_status(30, "Advertencia: popup de selección múltiple no se abrió.")

        update_status(40, "Ejecutando KOB1 (F8)...")
        _flush_sap_popups(session)
        try: session.ActiveWindow.sendVKey(8)
        except: wnd.sendVKey(8)

        grid = None
        for attempt in range(60):
            time.sleep(1.5)
            _flush_sap_popups(session)
            pct = 40 + int(attempt / 60 * 38)
            update_status(pct, f"Esperando resultados KOB1... ({attempt+1}s)")
            try:
                grid = find_alv_grid(session.findById("wnd[0]"))
                if grid: break
            except: pass

        if not grid:
            try:
                sbar = session.findById("wnd[0]/sbar")
                if sbar and sbar.Text:
                    if "no se ha seleccionado ningún" in sbar.Text.lower() or "no existen" in sbar.Text.lower():
                        return {"success": True, "data": [], "columns": [], "message": sbar.Text}
            except: pass
            return {"success": False, "error": "KOB1 no cargó resultados (timeout)."}

        update_status(82, f"Extrayendo {grid.RowCount} posiciones...")
        total = grid.RowCount
        cols  = list(grid.ColumnOrder) # Extraer TODAS las columnas sin límite
        data  = []
        for i in range(total):
            if i % 30 == 0: grid.firstVisibleRow = i # Scrolling más frecuente para forzar carga de buffer
            data.append({c: str(grid.GetCellValue(i, c)).strip() for c in cols})
            if i % 100 == 0:
                update_status(82 + int((i / max(total, 1)) * 16), f"Extrayendo {i}/{total}...")

        update_status(100, f"KOB1 completado: {total} posiciones extraídas.", False)
        return {
            "success": True,
            "data": data,
            "columns": cols,
            "message": f"{total} posiciones extraídas correctamente."
        }
    except Exception as e:
        return unify_error(e, "KOB1")
    finally:
        pythoncom.CoUninitialize()

# --- IWBK ESPECÍFICO (V19.2) ---
def extract_iwbk_data(orders):
    pythoncom.CoInitialize()
    try:
        session, error = connect_to_sap()
        if error: return {"success": False, "error": error}
        update_status(5, "Iniciando IWBK (V19.2)...")
        session.StartTransaction("IWBK"); time.sleep(2)
        wnd = session.ActiveWindow
        if orders:
            btn = wnd.findById("usr/btn%_AUFNR_%_APP_%-VALU_PUSH")
            if not btn: btn = find_button_recursive(wnd, "AUFNR")
            if btn:
                try: btn.press()
                except: wnd.sendVKey(4)
                time.sleep(2)
                popup = session.findById("wnd[1]")
                set_clipboard_text("\r\n".join(str(o) for o in orders))
                popup.sendVKey(24); time.sleep(1); popup.sendVKey(8)
        
        # VERSIÓN DE PRUEBA V20.2 - LOGGING AGRESIVO
        debug_log(f"[IWBK-V20.2] Iniciando configuración de variante. Órdenes: {len(orders) if orders else 0}")
        
        # ESPERAR a que SAP procese el cierre del popup de órdenes
        time.sleep(2.0)
        wnd = session.findById("wnd[0]")
        debug_log(f"[IWBK-V20.2] Ventana activa: {wnd.Text}")

        # Configurar variante /GERENCIA (Pedido por el usuario)
        update_status(30, "Configurando variante /GERENCIA...")
        variant_set = False
        
        # Intento 1: IDs directos conocidos
        for v_id in ["usr/ctxtP_ALV", "usr/ctxtP_VARI", "usr/ctxtVARIANT", "usr/ctxtALV_VARIANT", "usr/ctxtP_VARIAN", "usr/ctxtS_VARI"]:
            try:
                v = wnd.findById(v_id)
                if v:
                    debug_log(f"[IWBK-V20.2] Campo encontrado por ID: {v_id}. Tipo: {v.Type}")
                    v.setFocus()
                    v.Text = "/GERENCIA"
                    # Verificar si se aplicó
                    if v.Text == "/GERENCIA" or v.text == "/GERENCIA":
                        debug_log("[IWBK-V20.2] Texto aplicado correctamente.")
                    else:
                        debug_log(f"[IWBK-V20.2] ADVERTENCIA: El texto no parece haberse guardado. Valor actual: '{v.Text}'")
                        # Reintento con lowercase .text
                        try: v.text = "/GERENCIA"
                        except: pass
                    variant_set = True
                    break
            except: pass
            
        # Intento 2: Búsqueda por etiqueta visual
        if not variant_set:
            debug_log("[IWBK-V20.2] Intentando búsqueda por etiqueta 'Variante de salida'...")
            try:
                v = find_field_by_label(session, "Variante de salida")
                if v:
                    debug_log(f"[IWBK-V20.2] Campo encontrado por etiqueta en ID: {v.Id}")
                    v.setFocus()
                    v.Text = "/GERENCIA"
                    variant_set = True
            except Exception as e:
                debug_log(f"[IWBK-V20.2] Error en búsqueda por etiqueta: {str(e)}")

        if variant_set:
            try: 
                debug_log("[IWBK-V20.2] Confirmando variante con ENTER...")
                wnd.sendVKey(0) # Confirmar con Enter
                time.sleep(1.0)
            except: pass
        else:
            debug_log("[IWBK-V20.2] CRÍTICO: No se pudo localizar el campo de variante por ningún método.")

        debug_log("[IWBK-V20.2] Ejecutando reporte (F8)...")
        wnd.sendVKey(8)
        # GESTIÓN DE POPUPS CRÍTICA (EL "OK" QUE FALTABA)
        update_status(60, "Gestionando advertencias de SAP...")
        for _ in range(3):
            if session.Children.Count > 1:
                try:
                    debug_log(f"[IWBK] Cerrando popup: {session.findById('wnd[1]').Text}")
                    session.findById("wnd[1]").sendVKey(0) # OK
                    time.sleep(1.5)
                except: break
            else: break

        grid = None
        for _ in range(30):
            time.sleep(1); grid = find_alv_grid(session.findById("wnd[0]"))
            if grid: break
        if not grid: return {"success": False, "error": "No se cargó la tabla IWBK."}
        
        data = []; cols = list(grid.ColumnOrder)[:25]
        for i in range(grid.RowCount):
            if i % 40 == 0: grid.firstVisibleRow = i
            data.append({c: str(grid.GetCellValue(i, c)).strip() for c in cols})
        update_status(100, "IWBK Finalizado.", False)
        return {"success": True, "data": data, "columns": cols}
    except Exception as e: return unify_error(e, "IWBK")
    finally: pythoncom.CoUninitialize()

# --- MB52 DEFINITIVO V20.1 (LISTA ABAP — PORTAPAPELES DIRECTO) ---
def _flush_sap_popups(session):
    """Cierra todos los popups/diálogos abiertos en SAP (máx. 10 capas).
    Si detecta 'Salir del sistema', responde 'No'. De lo contrario, ESC."""
    for attempt in range(10):
        try:
            conn = session.Parent
            total_windows = conn.Children.Count  # sesiones no, pero usaremos Children del session
        except: break
        # Contar ventanas activas en la sesión
        open_wnds = []
        try:
            for wi in range(9, 0, -1):  # wnd[9] a wnd[1]
                try:
                    w = session.findById(f"wnd[{wi}]")
                    open_wnds.append((wi, w))
                except: pass
        except: pass

        if not open_wnds:
            break  # Solo queda wnd[0] — limpio

        for wi, w in open_wnds:
            try:
                title = str(getattr(w, "Text", "")).lower()
                debug_log(f"[FLUSH] Cerrando popup wnd[{wi}]: '{title}'")
                if "salir" in title or "exit" in title or "perder" in title:
                    # Responder "No" al diálogo de salida del sistema
                    try:
                        btn_no = find_button_recursive(w, "No") or find_button_recursive(w, "no")
                        if btn_no:
                            btn_no.press()
                        else:
                            w.sendVKey(12)  # ESC = equivale a "No"
                    except: w.sendVKey(12)
                elif "grabar" in title or "formato" in title or "fichero" in title or "save" in title:
                    # Cerrar el diálogo de exportar lista con ESC
                    w.sendVKey(12)
                else:
                    w.sendVKey(12)  # ESC genérico
                time.sleep(0.8)
            except: pass
        time.sleep(0.5)

def extract_mb52_data(materials=None):
    pythoncom.CoInitialize()
    data = []
    try:
        session, error = connect_to_sap()
        if error: return {"success": False, "error": error}
        update_status(5, "Iniciando MB52 V20.1 — limpiando estado SAP...")

        # 0. LIMPIEZA TOTAL: Cierra cualquier popup/diálogo abierto ANTES de navegar
        debug_log("[MB52-V20] Ejecutando limpieza de popups...")
        _flush_sap_popups(session)
        time.sleep(1)

        # 1. Navegar a MB52 con /n para asegurar pantalla limpia
        try:
            session.findById("wnd[0]/tbar[0]/okcd").Text = "/nMB52"
            session.findById("wnd[0]").sendVKey(0)
            time.sleep(3)
        except Exception as e:
            debug_log(f"[MB52-V20] Error navegando tras limpieza: {str(e)}")
            # Intentar una segunda limpieza y reintento
            _flush_sap_popups(session)
            time.sleep(1)
            try:
                session.findById("wnd[0]/tbar[0]/okcd").Text = "/nMB52"
                session.findById("wnd[0]").sendVKey(0)
                time.sleep(3)
            except Exception as e2:
                return {"success": False, "error": f"No se pudo navegar a MB52 tras doble intento: {str(e2)}"}

        wnd = session.ActiveWindow
        update_status(15, "Configurando variante /OCORREDOR...")

        # 2. Aplicar variante (ignorar errores si ya está aplicada)
        try:
            wnd.findById("usr/ctxtP_VARI").Text = "/OCORREDOR"
            wnd.sendVKey(0)
            time.sleep(1)
        except: pass

        # 3. Asegurar parámetros estándar
        try:
            wnd.findById("usr/radPA_FLT").Selected = True
        except: pass
        try:
            wnd.findById("usr/chkNOZERO").Selected = True
        except: pass

        # 4. Inyectar lista de materiales si existe
        if materials:
            update_status(25, f"Inyectando {len(materials)} materiales...")
            try:
                wnd.findById("usr/btn%_MATNR_%_APP_%-VALU_PUSH").press()
                time.sleep(1.5)
                wnd_m = session.findById("wnd[1]")
                set_clipboard_text("\r\n".join(str(m) for m in materials))
                safe_vkey(wnd_m, 24, 1)  # Paste (Shift+Del or Ctrl+Y in SAP = VKey 24)
                safe_vkey(wnd_m, 8, 1)   # F8 - Confirm
            except Exception as e:
                debug_log(f"[MB52-V20] Error inyectando materiales (continuando sin filtro): {str(e)}")

        # 5. Ejecutar reporte (F8) y esperar
        update_status(50, "Ejecutando reporte MB52 (F8)...")
        wnd_main = session.findById("wnd[0]")

        # Cerrar cualquier popup previo pendiente antes de F8
        for _ in range(3):
            aw = session.ActiveWindow
            if aw.Name != "wnd[0]":
                try: safe_vkey(aw, 12, 0.5)  # ESC popup
                except: break
            else: break

        safe_vkey(wnd_main, 8, 6)  # F8 - ejecutar

        # Manejar warnings/popups después de F8
        update_status(70, "Gestionando advertencias post-ejecución...")
        for _ in range(5):
            aw = session.ActiveWindow
            if aw.Name == "wnd[0]":
                # Verificar si hay mensaje de advertencia en la status bar
                try:
                    sbar_msg = str(session.findById("wnd[0]/sbar").Text)
                    mtype = str(getattr(session.findById("wnd[0]/sbar"), "MessageType", ""))
                    debug_log(f"[MB52-V20] Sbar: '{sbar_msg}' Tipo: '{mtype}'")
                    if mtype == "W" or "restringid" in sbar_msg.lower():
                        safe_vkey(wnd_main, 0, 2)  # Enter para aceptar warning
                        continue
                except: pass
                # Verificar título de ventana para saber si ya estamos en resultados
                title = str(getattr(aw, "Text", "")).lower()
                debug_log(f"[MB52-V20] Título ventana: '{title}'")
                if "visualiz" in title or "stock" in title or "inventario" in title or "almac" in title:
                    break  # Estamos en la pantalla de resultados
                # Si aún en selección, F8 de nuevo
                if "selecc" in title or "selec" in title:
                    safe_vkey(wnd_main, 8, 4)
            else:
                # Hay un popup activo — intentar OK/Enter
                debug_log(f"[MB52-V20] Popup detectado: {aw.Name} - {getattr(aw, 'Text', '')}")
                try:
                    safe_vkey(aw, 0, 1.5)  # Enter
                except: pass
            time.sleep(1)

        # 6. ESTRATEGIA PRINCIPAL: Intentar ALV Grid primero
        update_status(80, "Buscando tabla ALV interactiva...")
        grid = find_alv_grid(session.findById("wnd[0]"))

        if grid and grid.RowCount > 0:
            debug_log(f"[MB52-V20] ALV Grid encontrado ({grid.RowCount} filas). Extrayendo...")
            raw_cols = list(grid.ColumnOrder)
            total_rows = grid.RowCount
            for i in range(total_rows):
                if i % 50 == 0:
                    grid.firstVisibleRow = i
                    update_status(80 + int(15 * i / total_rows), f"Extrayendo fila {i}/{total_rows}...")
                row = {}
                for col in raw_cols:
                    try:
                        val = str(grid.GetCellValue(i, col)).strip()
                        row[col] = val
                        c_up = col.upper()
                        v_num = val.replace('.', '').replace(',', '.')
                        if any(x in c_up for x in ["MATNR", "MATERIAL"]): row["MATNR"] = val
                        elif any(x in c_up for x in ["MAKTX", "DESC"]): row["MAKTX"] = val
                        elif any(x in c_up for x in ["LGORT", "ALM"]): row["LGORT"] = val
                        elif any(x in c_up for x in ["LABST", "LIBRE", "STOCK", "UTILIZ"]): row["LABST"] = v_num
                        elif any(x in c_up for x in ["SALK3", "VALOR"]): row["VALOR"] = v_num
                    except: continue
                if row.get("MATNR"):
                    data.append(row)
            update_status(100, f"MB52 Finalizado: {len(data)} registros (ALV).", False)
            return {"success": True, "data": data, "columns": raw_cols, "rpa_version": "V20.0-ALV"}

        # 7. ESTRATEGIA FALLBACK: Lista ABAP → Exportar al portapapeles vía %pc
        update_status(85, "Lista ABAP detectada. Exportando al portapapeles (%pc)...")
        debug_log("[MB52-V20] No hay ALV Grid. Intentando exportación ABAP via %pc...")

        try:
            # Escribir %pc en la barra de comandos de SAP
            cmd_field = session.findById("wnd[0]/tbar[0]/okcd")
            cmd_field.Text = "%pc"
            session.findById("wnd[0]").sendVKey(0)
            time.sleep(2.5)
        except Exception as e:
            debug_log(f"[MB52-V20] Error enviando %pc: {str(e)}")
            return {"success": False, "error": f"No se pudo invocar el diálogo de exportación (%pc): {str(e)}"}

        # 8. Seleccionar "En el portapapeles" en el diálogo
        # Reintentar hasta 3 veces en caso de que el diálogo tarde en aparecer
        dlg = None
        for _wait in range(3):
            try:
                dlg = session.findById("wnd[1]")
                break
            except:
                time.sleep(1)
        if dlg is None:
            debug_log("[MB52-V20] No se abrió el diálogo de exportación tras %pc — intentando leer clipboard directamente")
            # Puede que el diálogo ya se cerró automáticamente; intentar leer clipboard como fallback
            try:
                win32clipboard.OpenClipboard()
                raw_data = ""
                try: raw_data = win32clipboard.GetClipboardData(win32con.CF_UNICODETEXT)
                except: pass
                win32clipboard.CloseClipboard()
                if raw_data and len(raw_data) > 50 and '|' in raw_data:
                    debug_log(f"[MB52-V20] Clipboard directo OK: {len(raw_data)} chars. Siguiente paso: parsear.")
                    # Saltar directo al paso de parseo
                    update_status(96, "Procesando datos de la lista ABAP (clipboard directo)...")
                    lines = raw_data.replace('\r\n', '\n').replace('\r', '\n').split('\n')
                    has_pipes = any('|' in l for l in lines[:20])
                    has_tabs  = any('\t' in l for l in lines[:20])
            except: pass
            if dlg is None:
                return {"success": False, "error": "El diálogo de exportación no apareció. Asegúrate de que la lista MB52 está en pantalla."}

        # Buscar el radio button de "portapapeles" / "clipboard"
        # Según el screenshot, 'En el portapapeles' está en la posición [4,0]
        selected = False
        debug_log("[MB52-V20] Buscando radio button de portapapeles en diálogo...")

        # INTENTO DIRECTO: índice conocido [4,0] (5ta opción del diálogo)
        for known_idx in [4, 3, 2, 1, 0, 5]:
            try:
                rb_id = f"usr/subSUBSCREEN_STEPLOOP:SAPLSPO5:0150/sub:SAPLSPO5:0150/radSPOPLI-SELFLAG[{known_idx},0]"
                rb = dlg.findById(rb_id)
                rb_text = str(getattr(rb, "Text", "")).lower()
                debug_log(f"  [radio {known_idx},0]: '{rb_text}'")
                if "portapa" in rb_text or "clip" in rb_text or "en el" in rb_text:
                    rb.Select()
                    selected = True
                    debug_log(f"[MB52-V20] RadioButton DIRECTO seleccionado: [{known_idx},0] = '{rb_text}'")
                    break
            except: pass

        if not selected:
            # FALLBACK: búsqueda exhaustiva en todas las combinaciones de índices
            debug_log("[MB52-V20] Búsqueda directa fallida — escaneando combinaciones...")
            for i in range(8):
                for row_i in range(5):
                    try:
                        rb_id = f"usr/subSUBSCREEN_STEPLOOP:SAPLSPO5:0150/sub:SAPLSPO5:0150/radSPOPLI-SELFLAG[{i},{row_i}]"
                        rb = dlg.findById(rb_id)
                        rb_text = str(getattr(rb, "Text", "")).lower()
                        debug_log(f"    [scan {i},{row_i}]: '{rb_text}'")
                        if "portapa" in rb_text or "clip" in rb_text:
                            rb.Select()
                            selected = True
                            debug_log(f"[MB52-V20] RadioButton (scan) seleccionado: [{i},{row_i}] = '{rb_text}'")
                            break
                    except: pass
                if selected: break

        if not selected:
            # Intento extra: búsqueda recursiva de texto
            rb = find_text_recursive_obj(dlg, "portapa") or find_text_recursive_obj(dlg, "clip")
            if rb:
                try:
                    rb.Select()
                    selected = True
                    debug_log("[MB52-V20] RadioButton encontrado recursivamente.")
                except: pass

        if not selected:
            debug_log("[MB52-V20] No se encontró el radio button de portapapeles. Volcando árbol del diálogo:")
            try:
                def dump_ids(node, depth=0):
                    try:
                        debug_log("  " * depth + f"[{getattr(node,'Id','?')}] {getattr(node,'Type','?')} text='{getattr(node,'Text','')}'")
                        if hasattr(node, "Children"):
                            for i in range(node.Children.Count): dump_ids(node.Children(i), depth+1)
                    except: pass
                dump_ids(dlg)
            except: pass
            return {"success": False, "error": "No se encontró la opción 'Portapapeles' en el diálogo de exportación SAP."}

        safe_vkey(dlg, 0, 3)  # Enter para confirmar

        # 9. Leer portapapeles
        update_status(92, "Leyendo datos del portapapeles...")
        raw_data = ""
        try:
            win32clipboard.OpenClipboard()
            try:
                raw_data = win32clipboard.GetClipboardData(win32con.CF_UNICODETEXT)
            except:
                try: raw_data = win32clipboard.GetClipboardData(win32con.CF_TEXT).decode('latin1', errors='replace')
                except: pass
            win32clipboard.CloseClipboard()
        except Exception as e:
            debug_log(f"[MB52-V20] Error leyendo portapapeles: {str(e)}")
            return {"success": False, "error": f"Error leyendo portapapeles: {str(e)}"}

        debug_log(f"[MB52-V20] Portapapeles leído: {len(raw_data)} chars.")

        if not raw_data or len(raw_data) < 20:
            return {"success": False, "error": "Portapapeles vacío tras exportación SAP. Verifica que la lista MB52 tiene datos."}

        # 10. Parsear la Lista ABAP
        update_status(96, "Procesando datos de la lista ABAP...")
        lines = raw_data.replace('\r\n', '\n').replace('\r', '\n').split('\n')
        debug_log(f"[MB52-V20] Líneas totales: {len(lines)}. Primeras 5:")
        for l in lines[:5]: debug_log(f"  '{l}'")

        # Detectar si es formato tabular con | o texto con tabulaciones
        has_pipes = any('|' in l for l in lines[:20])
        has_tabs  = any('\t' in l for l in lines[:20])

        col_names = ["MATNR", "MAKTX", "LABST", "VALOR", "LGORT", "UMB"]
        parsed = []

        if has_pipes:
            # Formato clásico SAP con barras |
            # Los datos están en formato: | MATNR | MAKTX | LABST | VALOR | LGORT | UMB |
            for line in lines:
                line = line.strip()
                if not line or '|' not in line: continue
                if line.startswith('--') or line.startswith('=='): continue
                parts = [p.strip() for p in line.split('|')]
                parts = [p for p in parts if p != '']
                if len(parts) < 3: continue
                # Detectar fila de datos: el primer campo debe ser un código numérico de material
                first = parts[0].strip()
                if not first or not first.replace('-','').replace(' ','').isdigit():
                    continue  # Saltar cabeceras, líneas de guiones, etc.
                row = {}
                row["MATNR"] = parts[0].strip() if len(parts) > 0 else ''
                row["MAKTX"] = parts[1].strip() if len(parts) > 1 else ''
                row["LABST"] = parts[2].strip().replace('.','').replace(',','.') if len(parts) > 2 else ''
                row["VALOR"] = parts[3].strip().replace('.','').replace(',','.') if len(parts) > 3 else ''
                row["LGORT"] = parts[4].strip() if len(parts) > 4 else ''
                row["UMB"]   = parts[5].strip() if len(parts) > 5 else ''
                if row["MATNR"]:
                    parsed.append(row)

        elif has_tabs:
            # Formato con tabulaciones — detectar cabecera y mapear columnas
            header_row = None
            for line in lines:
                if not line.strip(): continue
                cols_raw = [c.strip() for c in line.split('\t')]
                low = ' '.join(cols_raw).lower()
                if any(h in low for h in ['material', 'descripci', 'stock libre', 'valor libre', 'almac']):
                    header_row = cols_raw
                    break
            for line in lines:
                if not line.strip(): continue
                cols_raw = [c.strip() for c in line.split('\t')]
                if len(cols_raw) < 3: continue
                if header_row:
                    row = {header_row[i] if i < len(header_row) else f"COL{i}": cols_raw[i] for i in range(len(cols_raw))}
                else:
                    row = {col_names[i]: cols_raw[i] if i < len(cols_raw) else '' for i in range(len(col_names))}
                first_val = cols_raw[0] if cols_raw else ''
                if first_val and first_val.strip().isdigit(): parsed.append(row)

        else:
            # Formato ancho fijo: intentar parsear por posiciones detectadas
            debug_log("[MB52-V20] Formato no reconocido (sin | ni tabs). Intentando posiciones fijas...")
            for line in lines:
                if len(line) < 10: continue
                if '---' in line or line.strip().startswith('|'): continue
                # Heurística: la primera columna suele ser el material (números, 6-18 chars)
                parts = line.split()
                if parts and parts[0].replace('-','').isdigit() and len(parts[0]) >= 5:
                    row = {"MATNR": parts[0], "MAKTX": ' '.join(parts[1:-3]) if len(parts) > 4 else '',
                           "LABST": parts[-3] if len(parts) > 3 else '', "VALOR": parts[-2] if len(parts) > 2 else '',
                           "LGORT": parts[-1] if parts else ''}
                    parsed.append(row)

        debug_log(f"[MB52-V20] Filas parseadas: {len(parsed)}")
        if not parsed:
            return {"success": False, "error": f"Se exportaron {len(raw_data)} chars del portapapeles pero no se pudieron parsear filas válidas. El formato puede ser inesperado."}

        update_status(100, f"MB52 Finalizado: {len(parsed)} registros (Lista ABAP).", False)
        return {"success": True, "data": parsed, "columns": col_names, "total_materials": len(materials) if materials else 0, "rpa_version": "V20.0-ABAP-LIST"}

    except Exception as e:
        return unify_error(e, "MB52")
    finally:
        pythoncom.CoUninitialize()

if __name__ == '__main__':
    app.run(host='0.0.0.0', port=5001, debug=False, use_reloader=False, threaded=True)

