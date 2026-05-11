import os
from flask import Flask, jsonify, request, send_from_directory
from flask_cors import CORS
import win32com.client
import win32clipboard
import win32con
import pythoncom
import time
import traceback
import json
from datetime import datetime

# --- CACHÉ PERSISTENTE IWBK (archivo JSON en /backend) ---
IWBK_CACHE_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "iwbk_snapshot.json")

# --- UTILIDAD DE CAJA NEGRA (LOG FÍSICO) ---
LOG_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "robot_debug.log")

def debug_log(msg):
    try:
        ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]
        line = f"[{ts}] {msg}\n"
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(line)
        print(f"  [LOG] {msg}")
    except: pass

# Utilería de logs limpia
try:
    with open(LOG_FILE, "w", encoding="utf-8") as f:
        f.write(f"--- INICIO DE SESIÓN {datetime.now()} [V16-PORT-5052] ---\n")
except: pass

# --- MOTOR DE RESILIENCIA 14.0 - Escudo Galáctico Total ---
def unify_error(e, module="GENERAL"):
    tb = traceback.extract_tb(e.__traceback__)
    relevant_frame = None
    for frame in reversed(tb):
        if "sap_rpa_server.py" in frame.filename.lower():
            relevant_frame = frame
            break
    
    if not relevant_frame and tb:
        relevant_frame = tb[-1]

    if relevant_frame:
        error_loc = f"Linea {relevant_frame.lineno} en {relevant_frame.name} ({os.path.basename(relevant_frame.filename)})"
    else:
        error_loc = "Localización desconocida"
        
    error_info = traceback.format_exc()
    msg = f"\n[!!!] ERROR CRÍTICO [{module}] @ {error_loc}: {str(e)}\n{error_info}"
    debug_log(msg) # Volcado directo a la Caja Negra
    
    return {
        "success": False, 
        "error": f"[{module}] {str(e)}",
        "debug_trace": f"UBICACIÓN: {error_loc} | DETALLE: {str(e)}",
        "rpa_version": "V16.2-STABLE-PORT-5001"
    }

# Configuramos la carpeta raíz (un nivel arriba de /backend) como base de estáticos
root_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
app = Flask(__name__, static_folder=root_dir, template_folder=root_dir)
CORS(app)

# Variables globales para seguimiento de progreso en tiempo real
current_status = {
    "progress": 0,
    "message": "Esperando inicio...",
    "active": False
}

# --- PERSISTENCIA DEL PRESUPUESTO 2026 ---
BUDGET_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "sap_budget_2026.json")

@app.route('/api/status', methods=['GET'])
def get_status(): 
    """Endpoint para que el frontend detecte que el servidor está en línea."""
    return jsonify(current_status)

@app.route('/api/budget', methods=['GET', 'POST'])
def handle_budget():
    """Endpoint para guardar y cargar el presupuesto de forma persistente en disco."""
    if request.method == 'GET':
        if os.path.exists(BUDGET_FILE):
            try:
                with open(BUDGET_FILE, "r", encoding="utf-8") as f:
                    return jsonify(json.load(f))
            except: return jsonify({})
        return jsonify({})
    else:
        try:
            budget_data = request.get_json(force=True)
            with open(BUDGET_FILE, "w", encoding="utf-8") as f:
                json.dump(budget_data, f, ensure_ascii=False, indent=4)
            return jsonify({"success": True, "message": "Presupuesto guardado en el servidor."})
        except Exception as e:
            return jsonify({"success": False, "error": str(e)})

def update_status(progress, message, active=True):
    global current_status
    current_status["progress"] = progress
    current_status["message"] = message
    current_status["active"] = active
    try:
        print(f"  [STATUS] {progress}% - {message}")
    except: pass
    
    # Log to file for deep debugging
    log_path = os.path.join(root_dir, "backend", "robot_debug.log")
    try:
        with open(log_path, "a", encoding="utf-8", errors='replace') as f:
            f.write(f"[{time.strftime('%H:%M:%S')}] STATUS {progress}%: {message}\n")
    except Exception as e:
        print(f"Error escribiendo en log: {e}")

def find_by_name_recursive(node, target_name):
    """Busca un componente de ENTRADA por su nombre técnico de forma recursiva."""
    try:
        name = str(getattr(node, "Name", ""))
        t = node.Type
        input_types = ["GuiTextField", "GuiCTextField", "GuiComboBox", "GuiCheckBox", "GuiRadioButton"]
        if target_name in name and t in input_types:
            return node
        if hasattr(node, "Children"):
            for i in range(node.Children.Count):
                found = find_by_name_recursive(node.Children(i), target_name)
                if found: return found
    except: pass
    return None


@app.route('/api/pm/iwbk', methods=['GET', 'POST'])
def get_iwbk():
    print(f"  [DEBUG] Hit /api/pm/iwbk - Method: {request.method}")
    if request.method == 'GET':
        return jsonify({"success": True, "message": "IWBK Endpoint is UP. Use POST to trigger robot."})
    try:
        body = request.get_json(force=True) or {}
        orders = body.get('orders', [])
        
        if orders:
            print(f"  [API] Recibida petición IWBK con {len(orders)} órdenes.")
            update_status(0, f"Iniciando IWBK con {len(orders)} órdenes...", True)
        else:
            print(f"  [API] Recibida petición IWBK sin lista (Usando Portapapeles).")
            update_status(0, "Iniciando IWBK (Cargando datos desde portapapeles)...", True)
        
        response = extract_iwbk_data(orders)
        return jsonify(response)
    except Exception as e:
        print(f"  [API] Error crítico en ruta /iwbk: {e}")
        return jsonify({"success": False, "error": f"Error interno del servidor: {str(e)}"})

# ─────────────────────────────────────────────────────────────────────────────
# ENDPOINT: Guardar snapshot IWBK en disco (persistencia entre sesiones)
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
        debug_log(f"[IWBK-CACHE] Snapshot guardado: {len(data)} registros → {IWBK_CACHE_FILE}")
        return jsonify({"success": True, "message": f"{len(data)} registros IWBK guardados en disco.", "saved_at": snapshot['saved_at']})
    except Exception as e:
        return jsonify(unify_error(e, "SAVE-IWBK"))

# ─────────────────────────────────────────────────────────────────────────────
# ENDPOINT: Obtener snapshot IWBK guardado
# ─────────────────────────────────────────────────────────────────────────────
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

# ─────────────────────────────────────────────────────────────────────────────
# ENDPOINT: Match IWBK × MB52 (JOIN por MATNR)
# ─────────────────────────────────────────────────────────────────────────────
@app.route('/api/pm/match-iwbk-mb52', methods=['POST'])
def match_iwbk_mb52():
    """
    Recibe los datos de MB52 desde el frontend y hace un LEFT JOIN con el
    snapshot IWBK guardado en disco. Clave de unión: MATNR (código de material).
    Columnas de MB52 que se agregan a cada fila IWBK:
       - LABST  (Stock libre utilización)
       - SALK3  (Valor stock)
       - LGORT  (Almacén MB52)
       - WERKS  (Centro MB52)
       - MEINS  (UM)
       - MAKTX  (Descripción SAP — si la tiene MB52 y IWBK no)
    Indicador nuevo: STOCK_OK = True si LABST >= BDMNG, False si no.
    """
    try:
        body = request.get_json(force=True) or {}
        mb52_data = body.get('mb52_data', [])   # lista de dicts desde el frontend

        # Cargar snapshot IWBK desde disco
        if not os.path.exists(IWBK_CACHE_FILE):
            return jsonify({"success": False, "error": "No hay snapshot IWBK guardado. Ejecuta IWBK primero y guarda el snapshot."})
        with open(IWBK_CACHE_FILE, 'r', encoding='utf-8') as f:
            snapshot = json.load(f)
        iwbk_data = snapshot.get('data', [])

        if not iwbk_data:
            return jsonify({"success": False, "error": "El snapshot IWBK está vacío."})
        if not mb52_data:
            return jsonify({"success": False, "error": "No se recibieron datos MB52 para el cruce."})

        debug_log(f"[MATCH] Iniciando cruce: {len(iwbk_data)} filas IWBK × {len(mb52_data)} filas MB52")

        # Construir índice MB52 por MATNR → lista de filas (un material puede tener varios almacenes)
        mb52_idx = {}
        for row in mb52_data:
            matnr = str(row.get('MATNR', '')).strip().lstrip('0')
            if not matnr:
                continue
            mb52_idx.setdefault(matnr, []).append(row)

        def parse_qty(val):
            """Convierte cantidad SAP (1.500,000 o 1500.000) a float."""
            try:
                v = str(val).strip().replace(' ', '')
                if ',' in v and '.' in v:
                    # Formato europeo: 1.500,250 → 1500.250
                    v = v.replace('.', '').replace(',', '.')
                elif ',' in v:
                    v = v.replace(',', '.')
                return float(v)
            except:
                return 0.0

        matched = []
        unmatched_iwbk = []
        stats = {"total_iwbk": len(iwbk_data), "total_mb52": len(mb52_data),
                 "matched": 0, "unmatched": 0, "stock_ok": 0, "stock_nok": 0}

        for irow in iwbk_data:
            matnr_raw = str(irow.get('MATNR', '')).strip()
            matnr_key = matnr_raw.lstrip('0')

            mb52_rows = mb52_idx.get(matnr_key, [])

            if not mb52_rows:
                # Material no encontrado en MB52 → agregar con stock 0
                enriched = dict(irow)
                enriched['_MATCH_STATUS'] = 'NO_ENCONTRADO_MB52'
                enriched['LABST_MB52']    = '0'
                enriched['SALK3_MB52']    = '0'
                enriched['LGORT_MB52']    = ''
                enriched['WERKS_MB52']    = ''
                enriched['MEINS_MB52']    = ''
                enriched['STOCK_OK']      = False
                enriched['STOCK_DELTA']   = ''
                unmatched_iwbk.append(enriched)
                stats['unmatched'] += 1
                stats['stock_nok'] += 1
                continue

            # Agregar stock total (suma de todos los almacenes MB52 del material)
            total_labst = sum(parse_qty(r.get('LABST', 0)) for r in mb52_rows)
            total_salk3 = sum(parse_qty(r.get('SALK3', 0)) for r in mb52_rows)
            # Descripción desde MB52 si falta en IWBK
            maktx_mb52 = next((r.get('MAKTX', '') for r in mb52_rows if r.get('MAKTX')), '')
            lgort_list  = ', '.join(set(str(r.get('LGORT','')) for r in mb52_rows if r.get('LGORT')))
            werks_list  = next((r.get('WERKS','') for r in mb52_rows if r.get('WERKS')), '')
            meins       = next((r.get('MEINS','') for r in mb52_rows if r.get('MEINS')), '')

            bdmng = parse_qty(irow.get('BDMNG', 0))
            stock_ok = total_labst >= bdmng if bdmng > 0 else (total_labst > 0)

            enriched = dict(irow)
            enriched['_MATCH_STATUS']   = 'ENCONTRADO'
            enriched['LABST_MB52']      = str(round(total_labst, 3)).replace('.', ',')
            enriched['SALK3_MB52']      = str(round(total_salk3, 2)).replace('.', ',')
            enriched['LGORT_MB52']      = lgort_list
            enriched['WERKS_MB52']      = werks_list
            enriched['MEINS_MB52']      = meins
            enriched['STOCK_OK']        = stock_ok
            enriched['STOCK_DELTA']     = str(round(total_labst - bdmng, 3)).replace('.', ',')
            if not enriched.get('MAKTX') and maktx_mb52:
                enriched['MAKTX'] = maktx_mb52
            matched.append(enriched)
            stats['matched'] += 1
            if stock_ok:
                stats['stock_ok'] += 1
            else:
                stats['stock_nok'] += 1

        all_result = matched + unmatched_iwbk
        # Columnas del resultado
        base_cols = snapshot.get('columns', [])
        extra_cols = ['_MATCH_STATUS', 'LABST_MB52', 'SALK3_MB52', 'LGORT_MB52', 'WERKS_MB52', 'MEINS_MB52', 'STOCK_OK', 'STOCK_DELTA']
        result_cols = base_cols + [c for c in extra_cols if c not in base_cols]

        debug_log(f"[MATCH] Finalizado: {stats}")
        return jsonify({
            "success": True,
            "data": all_result,
            "columns": result_cols,
            "stats": stats,
            "iwbk_saved_at": snapshot.get('saved_at', ''),
            "message": f"Cruce completado: {stats['matched']} materiales encontrados, {stats['unmatched']} sin stock en MB52."
        })
    except Exception as e:
        return jsonify(unify_error(e, "MATCH-IWBK-MB52"))

@app.route('/api/pm/mb52', methods=['GET', 'POST'])
def get_mb52():
    print(f"  [DEBUG] Hit /api/pm/mb52 - Method: {request.method}")
    if request.method == 'GET':
        return jsonify({"success": True, "message": "MB52 Endpoint is UP. Use POST to trigger robot."})
    try:
        body = request.get_json(force=True) or {}
        materials = body.get('materials', [])
        
        if materials:
            print(f"  [API] Recibida petición MB52 con {len(materials)} materiales.")
            update_status(0, f"Iniciando MB52 con {len(materials)} materiales...", True)
        else:
            print(f"  [API] Recibida petición MB52 sin lista (Usando Portapapeles).")
            update_status(0, "Iniciando MB52 (Cargando datos desde portapapeles)...", True)
            
        response = extract_mb52_data(materials)
        return jsonify(response)
    except Exception as e:
        return jsonify(unify_error(e, "API-MB52"))

@app.route('/api/pm/avisos', methods=['GET'])
def get_avisos():
    update_status(0, "Iniciando extracción de Avisos...", True)
    response = extract_alv_data()
    return jsonify(response)

@app.route('/api/pm/ordenes', methods=['GET'])
def get_ordenes():
    update_status(0, "Iniciando extracción de Órdenes...", True)
    response = extract_ordenes_data()
    return jsonify(response)

@app.route('/api/pm/costos', methods=['GET'])
def get_costos():
    variante = request.args.get('variante', 'PM')
    periodo = request.args.get('periodo', '')
    ejercicio = request.args.get('ejercicio', '2026')
    fecha_valor = request.args.get('fechaValor', '')
    fast_sync = request.args.get('fastSync', 'false').lower() == 'true'
    
    response = extract_costos_data(variante, periodo, ejercicio, fecha_valor, fast_sync)
    return jsonify(response)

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
    return send_from_directory(root_dir, 'index.html')

@app.route('/<path:path>')
def serve_static(path):
    return send_from_directory(root_dir, path)

def connect_to_sap():
    pythoncom.CoInitialize() 
    try:
        sap_gui = win32com.client.GetObject("SAPGUI")
        engine = sap_gui.GetScriptingEngine
        for conn_idx in range(engine.Children.Count):
            conn = engine.Children(conn_idx)
            for sess_idx in range(conn.Children.Count):
                session = conn.Children(sess_idx)
                if session.ActiveWindow:
                    return session, None
        return engine.Children(0).Children(0), None
    except Exception as e:
        return None, f"SAP no encontrado: {str(e)}"

def find_alv_grid(node, is_detailed=False):
    """
    Recorre el árbol de controles SAP y devuelve el GuiGridView con MÁS FILAS.
    """
    candidates = []

    def _collect(n):
        try:
            t = getattr(n, "Type", "")
            if t == "GuiGridView" or (t == "GuiShell" and getattr(n, "SubType", "") == "GridView"):
                try:
                    rows = n.RowCount
                    if is_detailed and n.ColumnCount < 4:
                        pass
                    else:
                        candidates.append((rows, n))
                except:
                    candidates.append((0, n))
            if hasattr(n, "Children"):
                for i in range(n.Children.Count):
                    _collect(n.Children(i))
        except: pass

    _collect(node)

    if not candidates:
        return None
    candidates.sort(key=lambda x: x[0], reverse=True)
    return candidates[0][1]

def find_all_alv_grids(node):
    """
    Recorre el árbol de controles SAP y devuelve TODOS los GuiGridView encontrados.
    """
    grids = []
    def _collect(n):
        try:
            t = getattr(n, "Type", "")
            if t == "GuiGridView" or (t == "GuiShell" and getattr(n, "SubType", "") == "GridView"):
                grids.append(n)
            elif t == "GuiTableControl":
                grids.append(n)
            if hasattr(n, "Children"):
                for i in range(n.Children.Count):
                    _collect(n.Children(i))
        except: pass

    _collect(node)
    return grids


def close_blocker_popups(session):
    found_msg = ""
    # Intentar cerrar hasta 3 ventanas anidadas o popups bloqueantes
    for i in range(1, 4):
        try:
            popup_wnd = session.findById(f"wnd[{i}]")
            if not popup_wnd: continue
            
            p_title = str(getattr(popup_wnd, "Text", "")).lower()
            # Popups que se CANCELAN (VKey 12)
            blockers = ["ayuda", "informacin", "advertencia", "log", "mensajes", "error", "information", "atencin"]
            # Popups que se CONFIRMAN o CIERRAN (VKey 0 o 12)
            confirm_types = ["disponib", "availability", "verfgb", "guardar", "save", "confirmar"]

            is_blocker = any(b in p_title for b in blockers)
            is_confirm = any(b in p_title for b in confirm_types)

            if is_blocker or is_confirm:
                print(f"  [ROBOT] Tratando popup detectado: '{p_title}' en wnd[{i}]")
                if is_confirm:
                    # Intentar confirmar (Enter)
                    try: popup_wnd.sendVKey(0)
                    except: popup_wnd.sendVKey(12)
                else:
                    # Intentar cancelar (F12)
                    try: popup_wnd.sendVKey(12)
                    except: popup_wnd.sendVKey(0)
                time.sleep(0.6)
        except: break
    return found_msg

def extract_alv_data():
    pythoncom.CoInitialize()
    try:
        session, error = connect_to_sap()
        if error: return {"success": False, "error": error}
        
        # Resiliencia: Esperar a que wnd[0] esté disponible (E_PENDING)
        wnd = None
        for _ in range(10):
            try:
                wnd = session.findById("wnd[0]")
                if wnd: break
            except: time.sleep(1)
        if not wnd: return {"success": False, "error": "SESIÓN OCUPADA: SAP no responde a tiempo. Intenta de nuevo."}

        wnd.findById("tbar[0]/okcd").Text = "/nIW28"
        wnd.sendVKey(0)
        time.sleep(2)
        # Asegurar que el campo Aviso (QMNUM) esté vacío para extraer todos los avisos del periodo
        try:
            qmnum_field = wnd.findById("usr/ctxtRIQMEA20-QMNUM")
            if not qmnum_field: qmnum_field = find_by_name_recursive(wnd, "QMNUM")
            if qmnum_field:
                qmnum_field.setFocus()
                qmnum_field.Text = ""
                # También limpiar el campo de rango "hasta"
                try: wnd.findById("usr/ctxtRIQMEA20-QMNUM_LOW").Text = ""
                except: pass
                try: wnd.findById("usr/ctxtRIQMEA20-QMNUM_HIGH").Text = ""
                except: pass
        except: 
            # Fallback agresivo usando búsqueda recursiva
            try:
                f = find_by_name_recursive(wnd, "QMNUM")
                if f: f.Text = ""
            except: pass
        try: session.findById("wnd[0]/usr/ctxtDATUV").Text = "01.01.2026"
        except: pass
        try: session.findById("wnd[0]/usr/ctxtDATUB").Text = "31.12.2026"
        except: pass
        try: session.findById("wnd[0]/usr/chkQM_BZOBI").Selected = True
        except: pass
        try: session.findById("wnd[0]/usr/chkQM_BZOBZ").Selected = True
        except: pass
        try: session.findById("wnd[0]/usr/ctxtVARIANT").Text = "/OPERACIONES"
        except: pass
        wnd.sendVKey(8)
        grid = None
        for attempt in range(60):
            time.sleep(1.5)
            try:
                # El acceso a findById('wnd[0]') puede fallar con E_PENDING si SAP está procesando
                update_status(40 + int(attempt/60*30), f"Esperando ALV Avisos... ({attempt+1}s)")
                grid = find_alv_grid(session.findById("wnd[0]"))
                if grid: break
            except:
                # Ignorar errores de sesión ocupada y reintentar
                pass
        if not grid: return {"success": False, "error": "No se detectó la tabla de Avisos en SAP. Verifica los filtros."}
        data = []
        for i in range(grid.RowCount):
            if i % 30 == 0: grid.firstVisibleRow = i
            data.append({col: str(grid.GetCellValue(i, col)).strip() for col in list(grid.ColumnOrder)[:15]})
        update_status(100, "Sincronización Finalizada.", False)
        return {"success": True, "data": data, "columns": list(grid.ColumnOrder)[:15]}
    except Exception as e: return unify_error(e, "AVISOS")
    finally: pythoncom.CoUninitialize()

def extract_ordenes_data():
    pythoncom.CoInitialize()
    try:
        session, error = connect_to_sap()
        if error: return {"success": False, "error": error}
        
        wnd = None
        for _ in range(10):
            try:
                wnd = session.findById("wnd[0]")
                if wnd: break
            except: time.sleep(1)
        if not wnd: return {"success": False, "error": "No se pudo conectar a la ventana de SAP."}

        wnd.findById("tbar[0]/okcd").Text = "/nIW38"
        wnd.sendVKey(0)
        time.sleep(2)
        wnd.sendVKey(8)
        grid = None
        for attempt in range(60):
            time.sleep(1.5)
            try:
                update_status(40 + int(attempt/60*30), f"Esperando ALV Órdenes... ({attempt+1}s)")
                grid = find_alv_grid(session.findById("wnd[0]"))
                if grid: break
            except:
                pass
        if not grid: return {"success": False, "error": "No se detectó la tabla de Órdenes en SAP."}
        data = []
        for i in range(grid.RowCount):
            if i % 30 == 0: grid.firstVisibleRow = i
            data.append({col: str(grid.GetCellValue(i, col)).strip() for col in list(grid.ColumnOrder)[:15]})
        update_status(100, "Sincronización Finalizada.", False)
        return {"success": True, "data": data, "columns": list(grid.ColumnOrder)[:15]}
    except Exception as e: return unify_error(e, "ORDENES")
    finally: pythoncom.CoUninitialize()

def find_text_recursive_obj(obj, target_text):
    try:
        if target_text.lower() in str(getattr(obj, 'Text', '')).lower(): return obj
        if hasattr(obj, 'Children'):
            for i in range(obj.Children.Count):
                res = find_text_recursive_obj(obj.Children(i), target_text)
                if res: return res
    except: pass
    return None

def extract_costos_data(variante, periodo, ejercicio, fecha_valor, fast_sync=False):
    pythoncom.CoInitialize()
    try:
        session, error = connect_to_sap()
        if error: return {"success": False, "error": error}
        close_blocker_popups(session)
        wnd = session.findById("wnd[0]")
        title = str(getattr(session.ActiveWindow, "Text", "")).lower()
        print(f"  [ROBOT] Detectada Pantalla Actual: '{title}' (FastSync: {fast_sync})")
        
        in_report = any(word in title for word in ["detall", "lista bs", "estadst"])
        
        if not in_report:
            is_selection = any(word in title for word in ["mantenimiento", "liquidaci", "orden"])
            if fast_sync and is_selection:
                update_status(18, "Sincronización Rápida: Ejecutando actual (F8)...")
                try: session.ActiveWindow.sendVKey(8)
                except: wnd.sendVKey(8)
                time.sleep(1.5)
            else:
                if not is_selection:
                    update_status(5, "Navegando a ZCO09_KO8G...")
                    wnd.findById("tbar[0]/okcd").Text = "/nZCO09_KO8G"
                    wnd.sendVKey(0)
                    wnd.sendVKey(0)
                    time.sleep(4.0)
                    wnd = session.ActiveWindow
                    title = wnd.Text.lower()

                if any(word in title for word in ["mantenimiento", "liquidaci", "orden"]):
                    update_status(10, "Preparando selección...")
                    if not fast_sync:
                        try:
                            v_field = None
                            for v_id in ["usr/subBLOCK1:SAPLKASS:0100/ctxtCODIA-VARIANT", "usr/ctxtCODIA-VARIANT"]:
                                try:
                                    v_field = wnd.findById(v_id)
                                    if v_field: break
                                except: pass
                            if not v_field: v_field = find_by_name_recursive(wnd, "CODIA-VARIANT")
                            if v_field:
                                v_field.Text = variante if variante else "PM"
                                wnd.sendVKey(0)
                                time.sleep(2)
                                wnd = session.ActiveWindow
                        except: pass

                        update_status(15, "Llenando filtros...")
                        # IDs exactos según dump en vivo de ZCO09_KO8G:
                        # LKO74-PERIO   → usr/ctxtLKO74-PERIO   (GuiCTextField)
                        # LKO74-BUPERIO → usr/ctxtLKO74-BUPERIO (GuiCTextField)
                        # LKO74-GJAHR   → usr/txtLKO74-GJAHR    (GuiTextField — usa 'txt' NO 'ctxt')
                        # LKO74-BZDAT   → usr/ctxtLKO74-BZDAT   (GuiCTextField)
                        FIELD_ID_MAP = {
                            "LKO74-PERIO":   "usr/ctxtLKO74-PERIO",
                            "LKO74-BUPERIO": "usr/ctxtLKO74-BUPERIO",
                            "LKO74-GJAHR":   "usr/txtLKO74-GJAHR",
                            "LKO74-BZDAT":   "usr/ctxtLKO74-BZDAT",
                        }
                        for f_name, val in [("LKO74-PERIO", periodo), ("LKO74-BUPERIO", periodo), ("LKO74-GJAHR", ejercicio), ("LKO74-BZDAT", fecha_valor)]:
                            if not val: continue
                            elem = None
                            # 1. Intentar ID exacto conocido (prioridad máxima)
                            if f_name in FIELD_ID_MAP:
                                try:
                                    elem = wnd.findById(FIELD_ID_MAP[f_name])
                                except: pass
                            # 2. Fallback: probar todos los prefijos posibles (ctxt y txt)
                            if not elem:
                                for pref in ["usr/ctxt", "usr/txt",
                                             "usr/subBLOCK1:SAPLKASS:0100/ctxt",
                                             "usr/subBLOCK1:SAPLKASS:0100/txt",
                                             "usr/subBLOCK1:SAPLKASS:0200/ctxt"]:
                                    try:
                                        elem = wnd.findById(pref + f_name)
                                        if elem: break
                                    except: pass
                            # 3. Último recurso: búsqueda recursiva por nombre
                            if not elem:
                                elem = find_by_name_recursive(wnd, f_name)
                            if elem:
                                elem.setFocus()
                                elem.Text = str(val)
                                print(f"  [ROBOT] Campo '{f_name}' = '{val}' llenado OK.")
                            else:
                                print(f"  [ROBOT] ADVERTENCIA: Campo '{f_name}' NO encontrado.")
                        
                    update_status(18, "Ejecutando (F8)...")
                    try: session.ActiveWindow.sendVKey(8)
                    except: wnd.sendVKey(8)
                    time.sleep(2.0)
                    try:
                        sbar = session.findById("wnd[0]/sbar")
                        if sbar.MessageType == "E": return {"success": False, "error": f"Fallo SAP: {sbar.Text}"}
                    except: pass

        detailed_error = ""
        for attempt in range(200):
            time.sleep(2.0)
            try:
                curr_wnd = session.ActiveWindow
                curr_t = str(getattr(curr_wnd, "Text", "")).lower()
            except: curr_t = ""
            close_blocker_popups(session)
            try:
                sbar = session.findById("wnd[0]/sbar")
                if sbar.Text:
                    update_status(25, f"SAP: {sbar.Text}")
                    if sbar.MessageType in ["E", "W"]: detailed_error = sbar.Text
            except: pass
            
            is_detailed = "detall" in curr_t
            is_report_any = is_detailed or any(word in curr_t for word in ["lista", "estad", "detall"])

            if is_report_any or fast_sync:
                if not is_detailed and not fast_sync:
                    # ── DIAGNÓSTICO AUTOMÁTICO: dump de menús al log ──────────────
                    try:
                        log_lines = [f"\n[DUMP MENUS] Pantalla: {curr_t}\n"]
                        for top_idx in range(8):
                            try:
                                m_top = session.findById(f"wnd[0]/mbar/menu[{top_idx}]")
                                m_top_txt = str(getattr(m_top, "Text", ""))
                                log_lines.append(f"  MENU[{top_idx}] = '{m_top_txt}'")
                                for sub_idx in range(15):
                                    try:
                                        m_sub = session.findById(f"wnd[0]/mbar/menu[{top_idx}]/menu[{sub_idx}]")
                                        m_sub_txt = str(getattr(m_sub, "Text", ""))
                                        m_sub_id  = str(getattr(m_sub, "Id", ""))
                                        log_lines.append(f"      SUBMENU[{top_idx},{sub_idx}] = '{m_sub_txt}'  id={m_sub_id}")
                                    except: break
                            except: break
                        dump_str = "\n".join(log_lines)
                        print(dump_str)
                        with open("robot_debug.log", "a", encoding="utf-8") as lf:
                            lf.write(dump_str + "\n")
                    except: pass
                    # ── FIN DIAGNÓSTICO ───────────────────────────────────────────

                # El usuario solicitó explícitamente quedarse en "Lista bás."
                # No navegamos a detallada. Evaluamos si estamos en la pantalla extraíble.
                final_t = str(getattr(session.ActiveWindow, "Text", "")).lower()
                is_report_final = any(word in final_t for word in ["lista", "estad", "detall"])
                update_status(28, f"Pantalla actual: {final_t[:60]}")

                if is_report_final or fast_sync:
                    update_status(75, f"Confirmada Pantalla: {final_t[:50]}. Preparando extracción...")

                    update_status(85, "Extrayendo valores...")
                    all_grids = find_all_alv_grids(session.ActiveWindow)
                    
                    treatment_msg = ""
                    try:
                        def get_text_message(n):
                            try:
                                t_type = getattr(n, "Type", "")
                                t_text = str(getattr(n, "Text", ""))
                                if t_type == "GuiTextedit" and "tratamiento" in t_text.lower():
                                    return t_text
                                if t_type == "GuiLabel" and "cerrado con errores" in t_text.lower():
                                    return t_text
                                
                                if hasattr(n, "Children"):
                                    for i in range(n.Children.Count):
                                        res = get_text_message(n.Children(i))
                                        if res: return res
                            except: pass
                            return ""
                        
                        treatment_msg = get_text_message(session.ActiveWindow)
                        if not treatment_msg:
                            # Fallback
                            msg_obj = find_text_recursive_obj(session.ActiveWindow, "cerrado con errores")
                            if msg_obj: treatment_msg = msg_obj.Text
                    except: pass

                    final_msg = treatment_msg if treatment_msg else detailed_error
                    is_sap_error = "error" in final_msg.lower() or "fallo" in final_msg.lower()

                    if all_grids:
                        data = []
                        # Unificremos las columnas para no perder informacion.
                        # Usaremos Col1, Col2, Col3, etc. como fallback si no coinciden.
                        for g_idx, grid in enumerate(all_grids):
                            try:
                                t_type = getattr(grid, "Type", "")
                                if t_type == "GuiTableControl":
                                    # Extracción genérica para Table Control
                                    cols = []
                                    for c_idx in range(grid.Columns.Count):
                                        cols.append(grid.Columns.Item(c_idx).Name)
                                    
                                    total = grid.RowCount
                                    for i in range(total):
                                        # Intentar traer las filas visibles
                                        try:
                                            row_data = {"_SECCION": f"Tabla {g_idx+1}"}
                                            for c_name in cols:
                                                val = grid.GetCell(i, c_name).Text
                                                row_data[c_name] = str(val).strip()
                                            # Validar que no sea una fila vacía
                                            if any(v.strip() for k,v in row_data.items() if k != "_SECCION"):
                                                data.append(row_data)
                                        except: pass
                                else:
                                    # GuiGridView / GuiShell
                                    total = grid.RowCount
                                    cols = list(grid.ColumnOrder)[:20]
                                    for i in range(total):
                                        if i % 40 == 0: grid.firstVisibleRow = i
                                        row_data = {"_SECCION": f"Tabla {g_idx+1}"}
                                        for c in cols:
                                            row_data[c] = str(grid.GetCellValue(i, c)).strip()
                                        data.append(row_data)
                                        if i % 100 == 0: update_status(85, f"Extrayendo tabla {g_idx+1} ({i}/{total})...")
                            except Exception as ex:
                                print(f"Error extrayendo grid {g_idx}:", ex)

                        # Normalizar columnas para el response final
                        all_cols_set = set()
                        for row in data:
                            all_cols_set.update(row.keys())
                        
                        all_cols = ["_SECCION"] + [c for c in all_cols_set if c != "_SECCION"]

                        update_status(100, "Sincronización Finalizada.", False)
                        return {"success": True, "data": data, "columns": all_cols, "message": final_msg, "sap_error": is_sap_error}
                    else:
                        update_status(100, "Proceso finalizado (Sin lista de datos).", False)
                        return {"success": True, "data": [], "columns": [], "message": final_msg, "sap_error": is_sap_error}
            return {"success": False, "error": "Tiempo agotado u Ocurrió un problema de visibilidad en pantalla."}
    except Exception as e: return unify_error(e, "COSTOS")
    finally: pythoncom.CoUninitialize()

def set_clipboard_text(text):
    """Establece el texto en el portapapeles de Windows (compatible con SAP)."""
    try:
        win32clipboard.OpenClipboard()
        win32clipboard.EmptyClipboard()
        win32clipboard.SetClipboardData(win32con.CF_UNICODETEXT, text)
        win32clipboard.CloseClipboard()
        return True
    except Exception as e:
        print(f"  [IWBK] Error portapapeles: {e}")
        try: win32clipboard.CloseClipboard()
        except: pass
        return False

def find_checkbox_recursive(node, text_fragment, set_value=None):
    """Busca un GuiCheckBox cuyo texto/tooltip contenga text_fragment y lo activa/desactiva."""
    try:
        if node.Type == "GuiCheckBox":
            label = str(getattr(node, 'Text', '') or getattr(node, 'Tooltip', '') or '')
            if text_fragment.lower() in label.lower():
                if set_value is not None:
                    node.Selected = set_value
                return node
        if hasattr(node, 'Children'):
            for i in range(node.Children.Count):
                found = find_checkbox_recursive(node.Children(i), text_fragment, set_value)
                if found: return found
    except: pass
    return None

def find_button_recursive(node, text_fragment):
    """Busca un GuiButton cuyo tooltip/texto contenga text_fragment."""
    try:
        if node.Type == "GuiButton":
            label = str(getattr(node, 'Tooltip', '') or getattr(node, 'Text', '') or '')
            if text_fragment.lower() in label.lower():
                return node
        if hasattr(node, 'Children'):
            for i in range(node.Children.Count):
                found = find_button_recursive(node.Children(i), text_fragment)
                if found: return found
    except: pass
    return None

def extract_iwbk_data(orders):
    """
    Extrae datos de IWBK (Disponibilidad de Material por Ordenes de Trabajo).
    Flujo:
      1. Navegar a IWBK
      2. Marcar Pend. + En trat.
      3. Variante de salida = /GERENCIA
      4. Seleccion multiple de Orden → pegar ordenes via portapapeles
      5. F8 → extraer ALV
    """
    pythoncom.CoInitialize()
    try:
        session, error = connect_to_sap()
        if error: return {"success": False, "error": error}

        # --- 1. Navegar a IWBK (Mtodo Nativo Forzado) ---
        update_status(5, "Navegacin forzada a IWBK...")
        close_blocker_popups(session) # Limpiar cualquier bloqueo previo
        
        try:
            print("  [ROBOT] Ejecutando: StartTransaction(IWBK)")
            session.StartTransaction("IWBK")
        except:
            print("  [ROBOT] Fallback: session.findById('wnd[0]/tbar[0]/okcd').Text = '/nIWBK'")
            session.findById("wnd[0]/tbar[0]/okcd").Text = "/nIWBK"
            session.findById("wnd[0]").sendVKey(0)
            
        time.sleep(3.0) # Tiempo de carga transaccion
        wnd = session.ActiveWindow

        # --- 2. Configurar checkboxes Status (Pend + En trat, desmarcar Concluido + Hist) ---
        update_status(12, "Configurando filtros de status...")
        root = session.findById("wnd[0]")
        find_checkbox_recursive(root, "Pend",    True)
        find_checkbox_recursive(root, "En trat", True)
        find_checkbox_recursive(root, "conclu",  False)
        find_checkbox_recursive(root, "Hist",    False)

        # --- 3. Variante de salida = /GERENCIA ---
        update_status(16, "Asignando variante /GERENCIA...")
        variant_set = False

        # Lista de IDs tipicos para el campo "Variante de salida" en informes ABAP (IWBK)
        # P_VARI es el mas comun en informes estandar de SAP (IW*, MB*, etc.)
        for v_id in [
            "usr/ctxtP_VARI",              # El mas comun en ABAP reports (IWBK usa este)
            "usr/ctxtDISP_VARI",
            "usr/ctxtCODIA-VARIANT",
            "usr/ctxtVARIANT",
            "usr/ctxtALV_VARIANT",
            "usr/ctxtALV-VARIANT",
            "usr/ctxtLC_VARIANT",
            "usr/subSCREEN:SAPLSLVC:1111/ctxtSLVC_LAYO-VARIANT"
        ]:
            try:
                v = root.findById(v_id)
                if v:
                    v.setFocus()
                    v.Text = "/GERENCIA"
                    root.sendVKey(0)   # Enter para confirmar el valor
                    variant_set = True
                    print(f"  [IWBK] Variante aplicada via ID: {v_id}")
                    time.sleep(0.3)
                    break
            except: pass

        if not variant_set:
            # Busqueda recursiva por fragmentos del nombre de campo
            for name_frag in ["P_VARI", "VARI", "VARIANT", "LAYOUT", "LC"]:
                vf = find_by_name_recursive(root, name_frag)
                if vf:
                    try:
                        vf.setFocus()
                        vf.Text = "/GERENCIA"
                        root.sendVKey(0)
                        variant_set = True
                        print(f"  [IWBK] Variante aplicada via busqueda '{name_frag}': {getattr(vf, 'Id', '?')}")
                        time.sleep(0.3)
                        break
                    except: pass

        if not variant_set:
            print("  [IWBK] WARNING: Campo 'Variante de salida' no encontrado. Revisa el log con los IDs disponibles.")
            # Dump de todos los campos de texto para diagnostico
            def dump_text_fields(node, depth=0):
                try:
                    if node.Type in ["GuiTextField", "GuiCTextField"]:
                        print(f"  [DUMP] {'  '*depth} ID={getattr(node,'Id','?')} Name={getattr(node,'Name','?')} Text='{getattr(node,'Text','?')}'")
                    if hasattr(node, 'Children') and depth < 5:
                        for i in range(node.Children.Count):
                            dump_text_fields(node.Children(i), depth+1)
                except: pass
            dump_text_fields(root)

        # --- 4. Cargar órdenes (Solo si se recibieron del Dashboard) ---
        if orders:
            update_status(22, f"Inyectando {len(orders)} órdenes desde el Dashboard...")
            
            # Abrir Seleccion Multiple para Orden (AUFNR)
            multisel_opened = False
            # Patrón SAP para botón de selección múltiple del campo AUFNR
            btn_patterns = ["usr/btn%_AUFNR_%_APP_%-VALU_PUSH", "usr/btn%_AUFNR_%_APP_%-ACON", "usr/btn%_AUFNR_%_APP_%"]
            for pat in btn_patterns:
                try:
                    btn = root.findById(pat)
                    if btn:
                        btn.press()
                        multisel_opened = True
                        break
                except: pass

            if not multisel_opened:
                for fid in ["usr/ctxtAUFNR-LOW", "usr/ctxtAUFNR_LOW", "usr/ctxtAUFNR"]:
                    try:
                        f = root.findById(fid)
                        if f:
                            f.setFocus()
                            root.sendVKey(71)  # Shift+F4
                            multisel_opened = True
                            break
                    except: pass

            if multisel_opened and session.Children.Count > 1:
                update_status(30, "Pegando datos en SAP...")
                popup = session.findById("wnd[1]")
                orders_text = "\r\n".join(str(o) for o in orders)
                
                if set_clipboard_text(orders_text):
                    # Intentar botón de portapapeles
                    paste_btn_found = False
                    for kw in ["portapapeles", "clipboard", "import", "pegar", "paste"]:
                        btn = find_button_recursive(popup, kw)
                        if btn:
                            try:
                                btn.press()
                                paste_btn_found = True
                                break
                            except: pass
                    
                    if not paste_btn_found:
                        # Fallback: llenar tabla fila por fila
                        update_status(32, "Llenando tabla manual (portapapeles no disponible)...")
                        
                        def fill_table(table_node, vals):
                            try:
                                for i, v in enumerate(vals[:500]):
                                    try:
                                        if table_node.Type == "GuiTableControl":
                                            table_node.Rows(i).Cells(0).Text = str(v)
                                        else:
                                            col = table_node.ColumnOrder(0)
                                            table_node.SetCellValue(i, col, str(v))
                                            table_node.SetCurrentCell(i, col)
                                    except: break
                            except: pass

                        # Buscar la tabla en el popup
                        def find_table(node):
                            try:
                                if node.Type in ["GuiTableControl", "GuiGridView"] or \
                                   (node.Type == "GuiShell" and getattr(node, "SubType", "") in ["GridView"]):
                                    return node
                                if hasattr(node, "Children"):
                                    for i in range(node.Children.Count):
                                        r = find_table(node.Children(i))
                                        if r: return r
                            except: pass
                            return None

                        tbl = find_table(popup)
                        if tbl: fill_table(tbl, orders)

                time.sleep(0.5)
                # Confirmar la seleccion multiple (boton verde / F8)
                try: popup.sendVKey(8)   # F8 = Confirmar en SAP
                except: 
                    try: popup.sendVKey(0)   # Enter como fallback
                    except: pass
                time.sleep(1)
            else:
                update_status(30, "Advertencia: popup de selección múltiple no se abrió.")
        else:
            update_status(22, "Usando órdenes del portapapeles actual...")
            print("  [IWBK] Omitiendo inyección de datos: Se usará el portapapeles del usuario.")

        # --- 6. Ejecutar F8 ---
        update_status(40, "Ejecutando IWBK (F8)...")
        close_blocker_popups(session)
        try: session.ActiveWindow.sendVKey(8)
        except: wnd.sendVKey(8)

        # --- 7. Esperar y extraer ALV ---
        grid = None
        for attempt in range(90):
            time.sleep(1.5)
            close_blocker_popups(session)
            pct = 40 + int(attempt / 90 * 38)
            update_status(pct, f"Esperando resultados IWBK... ({attempt+1}s)")
            try:
                grid = find_alv_grid(session.findById("wnd[0]"))
                if grid: break
            except: pass

        if not grid:
            return {"success": False, "error": "IWBK no cargó resultados (timeout). Verifica que las órdenes sean válidas."}

        update_status(82, f"Extrayendo {grid.RowCount} materiales...")
        total = grid.RowCount
        cols  = list(grid.ColumnOrder)[:30]
        data  = []
        for i in range(total):
            if i % 40 == 0: grid.firstVisibleRow = i
            data.append({c: str(grid.GetCellValue(i, c)).strip() for c in cols})
            if i % 100 == 0:
                update_status(82 + int((i / max(total, 1)) * 16), f"Extrayendo {i}/{total}...")

        update_status(100, f"IWBK completado: {total} materiales encontrados.", False)
        return {
            "success": True,
            "data": data,
            "columns": cols,
            "total_orders": len(orders),
            "message": f"{total} registros de disponibilidad extraídos."
        }

    except Exception as e:
        return unify_error(e, "IWBK")
    finally:
        pythoncom.CoUninitialize()

def extract_kob1_data(fecha_desde, fecha_hasta):
    """
    Extrae el detalle de costos reales por orden (KOB1).
    Asume que el usuario ya tiene los IDs numéricos de las órdenes copiados en el portapapeles.
    """
    pythoncom.CoInitialize()
    try:
        session, error = connect_to_sap()
        if error: return {"success": False, "error": error}
        
        update_status(5, "Navegando a KOB1...")
        close_blocker_popups(session)
        
        try:
            session.StartTransaction("KOB1")
        except:
            session.findById("wnd[0]/tbar[0]/okcd").Text = "/nKOB1"
            session.findById("wnd[0]").sendVKey(0)
            
        time.sleep(3.0)
        wnd = session.ActiveWindow

        update_status(10, "Configurando Sociedad CO y Fechas...")
        
        # 1. Sociedad CO = 1000 (Usualmente KOKRS)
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
            
        # 2. Fechas de contabilización (Usualmente BUDAT)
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
                
        # 3. Variante de visualización (Usualmente P_VARI)
        update_status(15, "Configurando variante /ACL1...")
        for v_id in ["usr/ctxtP_VARI", "usr/ctxtVARIANT", "usr/ctxtALV_VARIANT"]:
            try:
                v = wnd.findById(v_id)
                if v:
                    v.Text = "/ACL1"
                    break
            except: pass

        # 4. Pegar órdenes desde el portapapeles (AUFNR)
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
                        wnd.sendVKey(71)  # Shift+F4
                        multisel_opened = True
                        break
                except: pass

        if multisel_opened and session.Children.Count > 1:
            popup = session.findById("wnd[1]")
            time.sleep(0.5)
            # Paste from clipboard directly via SAP VKey
            try: 
                popup.sendVKey(24) # Shift+F12 = Importar de Portapapeles
            except: pass
            time.sleep(0.5)
            # Confirm selection
            try: 
                popup.sendVKey(8)   # F8 = Confirmar
            except: 
                try: popup.sendVKey(0) 
                except: pass
            time.sleep(1)
        else:
            update_status(30, "Advertencia: popup de selección múltiple no se abrió.")

        # 5. Ejecutar (F8)
        update_status(40, "Ejecutando KOB1 (F8)...")
        close_blocker_popups(session)
        try: session.ActiveWindow.sendVKey(8)
        except: wnd.sendVKey(8)

        # 6. Esperar y extraer ALV
        grid = None
        for attempt in range(90):
            time.sleep(1.5)
            close_blocker_popups(session)
            pct = 40 + int(attempt / 90 * 38)
            update_status(pct, f"Esperando resultados KOB1... ({attempt+1}s)")
            try:
                grid = find_alv_grid(session.findById("wnd[0]"))
                if grid: break
            except: pass

        if not grid:
            # Check for empty report messages
            try:
                sbar = session.findById("wnd[0]/sbar")
                if sbar and sbar.Text:
                    if "no se ha seleccionado ningún" in sbar.Text.lower() or "no existen" in sbar.Text.lower():
                        return {"success": True, "data": [], "columns": [], "message": sbar.Text}
            except: pass
            return {"success": False, "error": "KOB1 no cargó resultados (timeout)."}

        update_status(82, f"Extrayendo {grid.RowCount} posiciones...")
        total = grid.RowCount
        cols  = list(grid.ColumnOrder)[:40] # KOB1 has many columns
        data  = []
        for i in range(total):
            if i % 40 == 0: grid.firstVisibleRow = i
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

def extract_mb52_data(materials):
    pythoncom.CoInitialize()
    try:
        session, error = connect_to_sap()
        if error: return {"success": False, "error": error}
        
        update_status(5, "Conectando a ventana SAP y navegando a MB52...")
        wnd = None
        for _ in range(10):
            try:
                wnd = session.findById("wnd[0]")
                if wnd: break
            except: time.sleep(1)
        if not wnd: return {"success": False, "error": "La ventana principal de SAP no está lista (Ocupada)."}

        # --- 0. SUPER-SANITIZACIÓN (Limpieza de Ventanas Zombi) ---
        update_status(5, "Escaneando y limpiando ventanas zombi de SAP...")
        try:
            for _ in range(5):
                if session.Children.Count > 1:
                    child_wnd = session.Children(session.Children.Count - 1)
                    print(f"  [ROBOT] Cerrando ventana residual: {getattr(child_wnd, 'Text', 'Sin Titulo')}")
                    child_wnd.sendVKey(12) # F12 = Cancelar/Salir
                    time.sleep(1.0)
                else: break
        except: pass

        # --- 0. RESETEO DE ESTADO NUCLEAR (Doble Salto) ---
        update_status(5, "Sanitizando sesión SAP (Reset V7.0-NUCLEAR)...")
        try:
            # Ir al home primero para limpiar cualquier estado de ventana previo
            wnd.findById("tbar[0]/okcd").Text = "/n"
            wnd.sendVKey(0)
            time.sleep(1.0)
            # Iniciar MB52 desde limpio
            wnd.findById("tbar[0]/okcd").Text = "/nMB52"
            wnd.sendVKey(0)
            time.sleep(2.0)
        except: pass

        wnd = session.ActiveWindow

        update_status(10, "Configurando Variante y Opciones MB52...")
        try:
            chk_no_zero = find_text_recursive_obj(wnd, "cero") or find_text_recursive_obj(wnd, "zero") 
            if chk_no_zero and getattr(chk_no_zero, "Type", "") == "GuiCheckBox":
                chk_no_zero.Selected = True
        except: pass

        try:
            rads = []
            def get_rads(n):
                if getattr(n, "Type", "") == "GuiRadioButton": rads.append(n)
                if hasattr(n, "Children"):
                    for i in range(n.Children.Count): get_rads(n.Children(i))
            get_rads(wnd)
            for r in rads:
                txt = getattr(r, "Text", "").lower()
                if "no jer" in txt or "non-hier" in txt:
                    r.Selected = True
                    break
        except: pass

        try:
            v_field = None
            for name in ["P_VARI", "VARIANT", "ALV_VARIANT"]:
                # Intentar primero por ID exacto (usr/ctxtName)
                try:
                    f = wnd.findById(f"usr/ctxt{name}")
                    if f: v_field = f
                except: pass
                
                if not v_field:
                    # Búsqueda rigurosa de input (no labels de texto)
                    def find_input(n, t_name):
                        try:
                            if t_name == getattr(n, "Name", "") and getattr(n, "Type", "") == "GuiCTextField":
                                return n
                            if hasattr(n, "Children"):
                                for i in range(n.Children.Count):
                                    res = find_input(n.Children(i), t_name)
                                    if res: return res
                        except: pass
                        return None
                    v_field = find_input(wnd, name)

                if v_field:
                    v_field.setFocus()
                    v_field.Text = "/OCORREDOR"
                    wnd.sendVKey(0) # Confirmar variante obligatoriamente
                    time.sleep(1.0)
                    break
        except: pass

        # --- 2. Cargar materiales (Solo si se recibieron del Dashboard) ---
        if materials:
            update_status(20, f"Inyectando {len(materials)} materiales desde el Dashboard...")
            multisel_opened = False
            btn_patterns = ["usr/btn%_MATNR_%_APP_%-VALU_PUSH", "usr/btn%_MATNR_%_APP_%"]
            for pat in btn_patterns:
                try:
                    btn = wnd.findById(pat)
                    if btn:
                        btn.press()
                        multisel_opened = True
                        break
                except: pass

            if not multisel_opened:
                for fid in ["usr/ctxtMATNR-LOW", "usr/ctxtMATNR_LOW", "usr/ctxtMATNR"]:
                    try:
                        f = wnd.findById(fid)
                        if f:
                            f.setFocus()
                            wnd.sendVKey(71)
                            multisel_opened = True
                            break
                    except: pass

            time.sleep(1.0)
            
            if multisel_opened and session.Children.Count > 1:
                popup = session.findById("wnd[1]")
                update_status(30, "Pegando materiales en SAP...")
                
                mats_text = "\r\n".join(str(m) for m in materials[:5000])
                if set_clipboard_text(mats_text):
                    paste_btn_found = False
                    for kw in ["portapapeles", "clipboard", "import", "pegar", "paste"]:
                        btn = find_button_recursive(popup, kw)
                        if btn:
                            btn.press()
                            paste_btn_found = True
                            break
                    
                    if not paste_btn_found:
                        # Fallback Enter
                        popup.sendVKey(0)
                        time.sleep(0.5)
                    else:
                        popup.sendVKey(8) # F8
                        time.sleep(1)
        else:
            update_status(20, "Usando materiales del portapapeles actual...")
            print("  [MB52] Omitiendo inyección: Se usará el portapapeles del usuario.")
        
        time.sleep(1)
        wnd = session.findById("wnd[0]")
        update_status(40, "Ejecutando consulta masiva MB52...")
        wnd.sendVKey(8)
        
        # --- ATAQUE NUCLEAR: Gestor Agresivo de Advertencias ---
        update_status(45, "Gestionando advertencias de SAP...")
        time.sleep(2.0)
        
        # Limpiar cualquier popup inicial (Rendimiento, Advertencia, etc.)
        for _ in range(3): # Hasta 3 capas de popups
            if session.Children.Count > 1:
                try:
                    popup_warn = session.findById("wnd[1]")
                    update_status(48, f"Auto-confirmando: {getattr(popup_warn, 'Text', 'Popup SAP')}")
                    popup_warn.sendVKey(0) # Dar Enter/Continuar
                    time.sleep(1.5)
                except: break
            else: break

        # --- Limpiar portapapeles ANTES de extraer para evitar datos residuales ---
        debug_log("[MB52] Limpiando portapapeles antes de extracción...")
        try:
            win32clipboard.OpenClipboard()
            win32clipboard.EmptyClipboard()
            win32clipboard.CloseClipboard()
        except: pass

        extraction_success = False
        debug_log("[MB52] Iniciando extracción de datos...")
        try:
            # MÉTODO A: Canal Directo ALV (GuiGridView)
            debug_log("[MB52] Intentando Método A: Canal Directo ALV...")
            grid = None
            def find_grid_deep(n):
                nonlocal grid
                try:
                    if getattr(n, "TypeAsNumber", 0) == 122 or getattr(n, "Type", "") == "GuiGridView":
                        grid = n
                        return True
                    if hasattr(n, "Children"):
                        for i in range(n.Children.Count):
                            if find_grid_deep(n.Children(i)): return True
                except: pass
                return False

            find_grid_deep(wnd)  # CORRECCIÓN: era 'main_wnd' (no definido) → usar 'wnd'
            
            if grid:
                debug_log("[MB52] Grid detectado. Intentando copia masiva...")
                update_status(60, "Extrayendo matriz por canal ALV...")
                try:
                    grid.selectAll()
                    grid.copyToClipboard()
                    extraction_success = True
                    debug_log("[MB52] Copia de Grid exitosa.")
                    time.sleep(2.0)
                except Exception as e_grid: 
                    debug_log(f"[MB52] Falló copia de Grid: {str(e_grid)}")
            else:
                debug_log("[MB52] No se encontró Grid. Pasando a canal secundario.")

            # MÉTODO B: La Llave Maestra (Ctrl+Shift+F9 / VKey 45)
            if not extraction_success:
                debug_log("[MB52] Iniciando Método B: La Llave Maestra (Menu Path)...")
                update_status(65, "Invocando Llave Maestra (Ruta de Menú Universal)...")
                try:
                    debug_log("[MB52] Limpiando popups antes de comando...")
                    close_blocker_popups(session)
                    
                    debug_log("[MB52] Enviando VKey 45 (Ctrl+Shift+F9)...")
                    main_wnd.sendVKey(45) 
                    time.sleep(1.5)
                    
                    popup = None
                    debug_log("[MB52] Esperando ventana de exportación (wnd[1])...")
                    for attempt in range(10):
                        try:
                            if session.Children.Count > 1:
                                popup = session.findById("wnd[1]")
                                debug_log(f"[MB52] Ventana detectada: {getattr(popup, 'Text', 'Sin Titulo')}")
                                break
                        except: pass
                        debug_log(f"[MB52] Intento {attempt+1}: Esperando wnd[1]...")
                        time.sleep(0.5)
                    
                    if popup:
                        debug_log("[MB52] Ventana confirmada. Buscando opción 'Portapapeles'...")
                        found_target = False
                        
                        # 1. Por texto (Universal)
                        rad = find_text_recursive_obj(popup, "portapapeles") or find_text_recursive_obj(popup, "clipboard")
                        if rad and getattr(rad, "Type", "") == "GuiRadioButton":
                            debug_log(f"[MB52] RadioButton encontrado por texto: {rad.Text}")
                            rad.Selected = True
                            found_target = True
                        
                        if not found_target:
                            debug_log("[MB52] Fallback: Intentando IDs ciegos para RadioButton...")
                            for rid in ["usr/radSPOPLI-SELFLAG[4,0]", "usr/radSPOPLI-SELFLAG[1,0]"]:
                                try:
                                    popup.findById(rid).Selected = True
                                    found_target = True
                                    debug_log(f"[MB52] RadioButton seleccionado por ID: {rid}")
                                    break
                                except: pass
                        
                        debug_log("[MB52] Enviando ENTER (VKey 0) al popup...")
                        popup.sendVKey(0) 
                        extraction_success = True
                        debug_log("[MB52] Exportación completada. Esperando sincronización de portapapeles...")
                        time.sleep(3.0)
                    else:
                        debug_log("[MB52] ERROR: La ventana de exportación no apareció tras VKey 45.")
                except Exception as ex_b:
                    debug_log(f"[MB52] EXCEPCIÓN en Llave Maestra (B): {str(ex_b)}")

            # MÉTODO C: La Infiltración (Menubar Path - Lista > Exportar > Fichero local...)
            if not extraction_success:
                debug_log("[MB52] Iniciando Método C: Infiltración de Menú (Menubar)...")
                update_status(70, "Infiltrando Menú (Lista > Exportar)...")
                try:
                    close_blocker_popups(session)
                    # Ruta estándar en ALV: Lista (menu[0]) -> Exportar (menu[1]) -> Fichero local... (menu[2])
                    # Usamos select() para activar el ítem de menú de forma programática (salta bloqueo %PC)
                    debug_log("[MB52] Seleccionando wnd[0]/mbar/menu[0]/menu[1]/menu[2]...")
                    session.findById("wnd[0]/mbar/menu[0]/menu[1]/menu[2]").select()
                    time.sleep(1.5)
                    
                    # El resto es igual que el Método B (manejo de popups)
                    popup = None
                    for attempt in range(8):
                        try:
                            if session.Children.Count > 1:
                                popup = session.findById("wnd[1]")
                                break
                        except: pass
                        time.sleep(0.5)
                    
                    if popup:
                        rad = find_text_recursive_obj(popup, "portapapeles") or find_text_recursive_obj(popup, "clipboard")
                        if rad:
                            debug_log(f"[MB52] RadioButton encontrado en Método C: {rad.Text}")
                            rad.Selected = True
                            popup.sendVKey(0)
                            extraction_success = True
                            debug_log("[MB52] Éxito en Método C.")
                            time.sleep(3.0)
                except Exception as ex_c:
                    debug_log(f"[MB52] EXCEPCIÓN en Infiltración (C): {str(ex_c)}")

            # MÉTODO D: El Último Recurso (Clic Físico en Toolbar)
            if not extraction_success:
                debug_log("[MB52] Iniciando Método D: Clic Físico en Toolbar...")
                update_status(75, "Buscando botón físico de exportación...")
                try:
                    toolbar = session.findById("wnd[0]/tbar[1]")
                    btn = None
                    for i in range(toolbar.Children.Count):
                        child = toolbar.Children(i)
                        txt = getattr(child, "Tooltip", "").lower() + getattr(child, "Text", "").lower()
                        if "export" in txt or "fich" in txt or "local" in txt:
                            btn = child
                            break
                    
                    if btn:
                        debug_log(f"[MB52] Botón encontrado: {btn.Text or btn.Tooltip}. Pulsando...")
                        btn.press()
                        time.sleep(1.5)
                        # Verificar popup... (reutilizamos lógica)
                        if session.Children.Count > 1:
                            popup = session.findById("wnd[1]")
                            rad = find_text_recursive_obj(popup, "portapapeles") or find_text_recursive_obj(popup, "clipboard")
                            if rad:
                                rad.Selected = True
                                popup.sendVKey(0)
                                extraction_success = True
                                debug_log("[MB52] Éxito en Método D.")
                except Exception as ex_d:
                    debug_log(f"[MB52] EXCEPCIÓN en Método D: {str(ex_d)}")

        except Exception as ex:
             debug_log(f"[MB52] EXCEPCIÓN GENERICA EN EXTRACCIÓN: {str(ex)}")

        # --- 4. Validación de Datos (Clipboard) ---
        debug_log("[MB52] Abriendo portapapeles para validación...")
        try:
            win32clipboard.OpenClipboard()
            clip_data = win32clipboard.GetClipboardData(13) # CF_UNICODETEXT
            debug_log(f"[MB52] Captura completada. Longitud datos: {len(clip_data) if clip_data else 0}")
        except Exception as cl_ex:
            debug_log(f"[MB52] Error crítico leyendo portapapeles: {str(cl_ex)}")
            clip_data = ""
        finally:
            try: win32clipboard.CloseClipboard()
            except: pass
        
        if not clip_data or len(clip_data) < 100:
             debug_log("[MB52] ERROR FINAL: Portapapeles vacío o insuficiente. Extracción fallida.")
             raise Exception("No se capturaron datos en el portapapeles. SAP podría haber bloqueado la extracción.")
        
        debug_log("[MB52] Procesando líneas de texto...")
        update_status(85, "Procesando matriz de inventario...")
        lines = clip_data.strip().split('\n')
        
        cols = []
        data = []
        header_idx = -1
        delimiter = None  # '|' o '\t'
        
        # ── PASO 1: Detectar formato y cabecera ─────────────────────────────────
        # Palabras clave que identifican la fila de cabecera en cualquier formato
        HEADER_KEYWORDS = ['material', 'mat.', 'matnr', 'libre', 'stock', 'almac', 'valor']
        
        for idx, line in enumerate(lines[:60]):
            line_stripped = line.strip()
            low = line_stripped.lower()
            if not any(kw in low for kw in HEADER_KEYWORDS):
                continue
            # Detectar el delimitador de esta línea
            if line_stripped.startswith('|') or '|' in line_stripped:
                delimiter = '|'
                raw_parts = line_stripped.split('|')
                if raw_parts and raw_parts[0] == '': raw_parts.pop(0)
                if raw_parts and raw_parts[-1].strip() == '': raw_parts.pop(-1)
                cols = [c.strip() for c in raw_parts]
            elif '\t' in line_stripped:
                delimiter = '\t'
                cols = [c.strip() for c in line_stripped.split('\t')]
            else:
                continue  # Línea no parseable, seguir buscando
            
            if len(cols) >= 2:
                header_idx = idx
                debug_log(f"[MB52] Cabecera encontrada (línea {idx}, delim='{delimiter}'): {cols}")
                break
        
        if header_idx == -1:
            # Fallback: Intentar leer directamente del grid en memoria si está disponible
            debug_log("[MB52] No se pudo detectar cabecera. Primeras líneas del portapapeles:")
            for l in lines[:10]:
                debug_log(f"  >> {repr(l[:120])}")
            return {"success": False, "error": "Fallo al identificar la estructura de columnas en el reporte exportado."}

        # ── PASO 2: Mapear nombres de columna a claves técnicas SAP ─────────────
        def get_tech_key(col_desc):
            c = col_desc.lower().strip()
            if not c: return None
            
            res = None
            if ('material' in c or c == 'mat.') and 'descrip' not in c: res = 'MATNR'
            elif 'descrip' in c or 'denom.mat.' in c or 'denom. mat' in c: res = 'MAKTX'
            elif 'valor' in c or 'val.' in c or 'salk3' in c: res = 'SALK3'
            elif 'libre' in c or 'labst' in c: res = 'LABST'
            elif 'denom.alm' in c or 'almac' in c or 'alm' in c: res = 'LGORT'
            elif 'lote' in c: res = 'CHARG'
            elif 'centro' in c or 'cent' in c: res = 'WERKS'
            elif c in ('umb', 'um', 'unid', 'unit'): res = 'MEINS'
            elif 'tipo' in c: res = 'MTART'
            elif 'denom.alm' in c: res = 'LGORT'
            else: res = col_desc.strip().upper().replace(' ', '_')[:20]
            
            debug_log(f"  [TECH_KEY] col_desc={repr(col_desc)} -> c={repr(c)} -> res={res}")
            return res
        
        tech_cols = [get_tech_key(c) for c in cols]
        # Eliminar Nones (columnas vacías de selección)
        valid_pairs = [(tc, i) for i, tc in enumerate(tech_cols) if tc]
        tech_cols_clean = [tc for tc, _ in valid_pairs]
        idx_map = [i for _, i in valid_pairs]  # índices originales
        cols = tech_cols_clean
        
        debug_log(f"[MB52] Columnas técnicas detectadas: {cols}")
        
        # ── PASO 3: Parsear filas de datos ──────────────────────────────────────
        last_matnr = ""
        last_maktx = ""
        last_werks = ""
        
        for line in lines[header_idx + 1:]:
            line = line.strip()
            if not line: continue
            # Saltar líneas de separación (----, ====, etc.)
            if all(c in '-=|+ \t' for c in line): continue
            
            # Dividir según el delimitador detectado
            if delimiter == '|':
                if not line.startswith('|'): continue
                raw_vals = line.split('|')
                if raw_vals and raw_vals[0] == '': raw_vals.pop(0)
                if raw_vals and raw_vals[-1].strip() == '': raw_vals.pop(-1)
                all_vals = [v.strip() for v in raw_vals]
            else:  # tab
                all_vals = [v.strip() for v in line.split('\t')]
            
            if len(all_vals) < 2: continue
            
            # Extraer solo las columnas con índices válidos
            vals = [all_vals[i] if i < len(all_vals) else '' for i in idx_map]
            
            if len(vals) < len(tech_cols_clean): continue
            
            row_dict = dict(zip(tech_cols_clean, vals))
            
            # Saltar filas de totales/summary
            row_str = " ".join(vals).upper()
            if any(x in row_str for x in ["TOTAL", "SUMA", "RESULTADO", "SUM"]): continue
            
            # --- LÓGICA DE ARRASTRE (Fill-Down para material y centros) ---
            curr_matnr = row_dict.get('MATNR', '').strip()
            if curr_matnr and len(curr_matnr) > 1:
                last_matnr = curr_matnr
                if row_dict.get('MAKTX'):
                    last_maktx = row_dict['MAKTX']
            else:
                row_dict['MATNR'] = last_matnr
                if not row_dict.get('MAKTX'):
                    row_dict['MAKTX'] = last_maktx
            
            curr_werks = row_dict.get('WERKS', '').strip()
            if curr_werks:
                last_werks = curr_werks
            else:
                row_dict['WERKS'] = last_werks
            
            # Limpiar formato numérico (espacios en cantidades)
            for knum in ['LABST', 'SALK3']:
                if row_dict.get(knum):
                    row_dict[knum] = row_dict[knum].replace(' ', '')
            
            # Solo agregar si tiene almacén, lote o stock real
            has_payload = (row_dict.get('LGORT') or row_dict.get('CHARG') or
                           (row_dict.get('LABST') and row_dict['LABST'] not in ('0,000', '0.000', '0')))
            if row_dict.get('MATNR') and has_payload:
                data.append(row_dict)
        
        total = len(data)

        update_status(100, f"MB52 completado: {total} registros.", False)
        return {
            "success": True,
            "data": data,
            "columns": cols,
            "total_materials": len(materials),
            "message": f"{total} agrupaciones de stock extraídas.",
            "rpa_version": "V16.2-STABLE-PORT-5001"
        }

    except Exception as e:
        return unify_error(e, "MB52-CORE")
    finally:
        try: pythoncom.CoUninitialize()
        except: pass

if __name__ == '__main__':
    # Purga de caché segura antes de arrancar
    try:
        import shutil
        pycache_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "__pycache__")
        if os.path.exists(pycache_path):
            shutil.rmtree(pycache_path)
    except: pass

    print("\n" + "="*50)
    print("--- MOTOR GALÁCTICO V16.2 INICIADO EN PUERTO 5001 ---")
    print("="*50 + "\n")
    app.run(host='0.0.0.0', port=5001, debug=False, use_reloader=False, threaded=True)
