console.log("--- SCRIPT.JS CARGADO CORRECTAMENTE ---");
// Global Registration for Chart Plugins
try {
    if (typeof Chart !== 'undefined' && typeof ChartDataLabels !== 'undefined') {
        Chart.register(ChartDataLabels);
    }
} catch (e) {
    console.error("Error registrando Chart plugins:", e);
}
if (typeof Chart !== 'undefined') {
    Chart.defaults.color = '#1e293b';
    Chart.defaults.font.family = 'Montserrat';
    Chart.defaults.scale.grid.color = 'rgba(0, 0, 0, 0.05)';
}

// ==========================================
// VARIABLES GLOBALES SIMPLES (Arquitectura directa)
// ==========================================

let currentView = 'avisos';
let activeQuickFilter = null; // null | 'matched' | 'unmatched' | 'stock_ok' | 'stock_nok'
let globalData = [];
let lastFilteredData = [];
let globalColumns = [];
let moduleStore = {
    data: {},
    columns: {},
    filters: {}
};

// Memoria persistente para el mapeo Orden -> Receptor (KO88/ZCO03)
let orderReceptorMap = {};
let receptorNameToIdMap = {}; // Fallback para buscar ID por Nombre si no hay orden
const dashboardOriginalTitle = document.title; // Guardar título original
try {
    const savedMap = localStorage.getItem('sap_order_receptor_map');
    if (savedMap) {
        orderReceptorMap = JSON.parse(savedMap);
        // Poblar el mapa de nombres al inicio
        Object.values(orderReceptorMap).forEach(m => {
            if (m.name && m.id) receptorNameToIdMap[m.name] = m.id;
        });
    }
} catch (e) {
    console.error("Error cargando mapeo de receptores:", e);
}
let charts = {};
let isFastSyncActive = false;
let statusInterval = null;
let analyticalFilters = {
    paretoActive: false,
    healthStatus: 'all', // 'all', 'good', 'warn', 'crit'
    paretoSet: new Set()
};

// Memoria persistente para el Presupuesto 2026
let sap_budget_2026 = {};
try {
    const savedBudget = localStorage.getItem('sap_budget_2026');
    if (savedBudget) sap_budget_2026 = JSON.parse(savedBudget);
} catch (e) {
    console.error("Error cargando presupuesto:", e);
}

/**
 * Sincroniza el presupuesto con el servidor (Carga al conectar, Guarda al subir)
 */
async function syncBudgetWithServer(data = null) {
    if (!activeBaseURL) return;
    try {
        if (data) {
            // Guardar en el servidor (Upload)
            const res = await fetch(activeBaseURL + '/api/budget', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(data)
            });
            const result = await res.json();
            if (result.success) console.log("[BUDGET] ✅ Presupuesto respaldado en servidor.");
        } else {
            // Cargar desde el servidor (Init)
            const res = await fetch(activeBaseURL + '/api/budget');
            if (res.ok) {
                const serverBudget = await res.json();
                if (serverBudget && Object.keys(serverBudget).length > 0) {
                    sap_budget_2026 = serverBudget;
                    localStorage.setItem('sap_budget_2026', JSON.stringify(serverBudget));
                    console.log("[BUDGET] 📥 Presupuesto recuperado desde servidor.");
                    // Refrescar vista si es necesario
                    if (typeof _pivotCurrentView !== 'undefined' && _pivotCurrentView === 'presupuesto') {
                        renderBudgetComparisonTable(_pivotData);
                    }
                }
            }
        }
    } catch (e) {
        console.warn("[BUDGET] ⚠️ Error de sincronización:", e);
    }
}

const monthNames = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];



// Referencias DOM directas (se asignan en DOMContentLoaded)
let tableTitle, connectionStatus, emptyState, loader, dataTable, tableHead, tableBody;

// Alias para compatibilidad con código existente
const originalGetElementById = document.getElementById.bind(document);

// ============================================================
// DETECCION INTELIGENTE DE ENDPOINT (Local / Tunel / Offline)
// ============================================================
// Inicialización inmediata: si es localhost/5001, conectar de inmediato
let activeBaseURL = (window.location.port === '5001' || window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') ? window.location.origin : null;

/**
 * Intenta conectarse a una URL base. Retorna true si responde.
 */
async function pingEndpoint(baseURL, timeoutMs = 5000) {
    try {
        const controller = new AbortController();
        const tid = setTimeout(() => controller.abort(), timeoutMs);
        const res = await fetch(baseURL + '/api/status', { 
            signal: controller.signal, 
            cache: 'no-store',
            mode: 'cors' 
        });
        clearTimeout(tid);
        return res.ok;
    } catch (err) {
        console.warn(`[PING] Error conectando a ${baseURL}:`, err.message);
        return false;
    }
}

/**
 * Detecta el endpoint disponible: local -> tunel guardado -> null (offline).
 * Actualiza el badge de conexion en la navbar.
 */
async function detectAndSetEndpoint() {
    // Si ya detectamos local por el origin, no pierdas tiempo probando
    if (activeBaseURL && (activeBaseURL.includes('localhost') || activeBaseURL.includes('127.0.0.1'))) {
        console.log("[CONN] Ya conectado en local (Fast Path)");
        updateConnectionBadge('local');
        return;
    }
    
    console.log("[CONN] Iniciando detección de endpoint... (URL Actual: " + window.location.href + ")");
    updateConnectionBadge('connecting');

    // 0. Failsafe Directo: Si estamos en puerto 5001 o localhost, es LOCAL.
    const currentPort = window.location.port;
    const currentHost = window.location.hostname;
    
    if (currentPort === '5001' || currentHost === 'localhost' || currentHost === '127.0.0.1') {
        activeBaseURL = window.location.origin;
        console.log(`[CONN] ✅ Forzando conexión local por puerto/host: ${activeBaseURL}`);
        
        // Pequeño delay para asegurar que el DOM está listo
        setTimeout(() => {
            updateConnectionBadge('local');
            syncBudgetWithServer(); // Sincronizar presupuesto al conectar
        }, 100);
        return;
    }

    // 1. Probar conexión relativa (Failsafe)
    const candidates = [
        window.location.origin,
        'http://localhost:5001',
        'http://127.0.0.1:5001',
        'http://localhost:8000'
    ];
    
    const savedTunnel = localStorage.getItem('sap_tunnel_url');
    if (savedTunnel) candidates.push(savedTunnel);

    // 2. Probar cada uno secuencialmente
    for (const url of [...new Set(candidates)]) { // Set para evitar duplicados
        console.log(`[CONN] Probando endpoint: ${url}`);
        const isOk = await pingEndpoint(url, 3000);
        if (isOk) {
            activeBaseURL = url;
            console.log(`[CONN] ✅ Conectado exitosamente a: ${url}`);
            
            const isLocal = url.includes('localhost') || url.includes('127.0.0.1') || url === window.location.origin;
            updateConnectionBadge(isLocal ? 'local' : 'remote', url);
            
            // --- SINCRONIZACION AUTOMATICA DE DATOS ---
            syncBudgetWithServer(); 
            
            return;
        }
    }

    // 3. Si nada funcionó
    console.warn("[CONN] ❌ No se detectó ningún servidor activo.");
    activeBaseURL = null;
    updateConnectionBadge('offline');
}

/**
 * Actualiza el badge de estado de conexion en la topbar.
 */
function updateConnectionBadge(state, tunnelURL = '') {
    const badge = document.getElementById('conn-badge');
    const badgeText = document.getElementById('conn-badge-text');
    if (!badge) return;
    badge.className = 'conn-badge'; // reset
    if (state === 'connecting') {
        badge.classList.add('conn-connecting');
        if (badgeText) badgeText.textContent = 'Conectando...';
    } else if (state === 'local') {
        badge.classList.add('conn-local');
        if (badgeText) badgeText.textContent = '🟢 Local (SAP Directo)';
    } else if (state === 'remote') {
        badge.classList.add('conn-remote');
        const domain = tunnelURL.replace('https://', '').split('.')[0];
        if (badgeText) badgeText.textContent = `🟡 Remoto (${domain}...)`;
    } else {
        badge.classList.add('conn-offline');
        if (badgeText) badgeText.textContent = '🔴 Sin conexión (Offline)';
    }
}

/**
 * Abre el modal de configuracion del servidor remoto.
 */
function openServerConfig() {
    const modal = document.getElementById('modal-server-config');
    if (modal) {
        const input = document.getElementById('tunnel-url-input');
        if (input) input.value = localStorage.getItem('sap_tunnel_url') || '';
        modal.classList.add('active');
    }
}

function closeServerConfig() {
    const modal = document.getElementById('modal-server-config');
    if (modal) modal.classList.remove('active');
}

async function saveAndTestTunnelURL() {
    const input = document.getElementById('tunnel-url-input');
    if (!input) return;
    let url = input.value.trim().replace(/\/$/, ''); // quitar slash final
    if (!url) {
        localStorage.removeItem('sap_tunnel_url');
        closeServerConfig();
        await detectAndSetEndpoint();
        return;
    }
    if (!url.startsWith('http')) url = 'https://' + url;
    
    const statusEl = document.getElementById('tunnel-test-status');
    if (statusEl) { statusEl.textContent = 'Probando conexion...'; statusEl.style.color = '#f59e0b'; }
    
    const ok = await pingEndpoint(url, 5000);
    if (ok) {
        localStorage.setItem('sap_tunnel_url', url);
        if (statusEl) { statusEl.textContent = '✅ Conexion exitosa! Guardando...'; statusEl.style.color = '#10b981'; }
        setTimeout(async () => {
            closeServerConfig();
            await detectAndSetEndpoint();
        }, 1200);
    } else {
        if (statusEl) { statusEl.textContent = '❌ No se pudo conectar. Verifica la URL.'; statusEl.style.color = '#ef4444'; }
    }
}

// Iniciar deteccion al cargar la pagina
document.addEventListener('DOMContentLoaded', () => {
    // Asignar referencias DOM directas
    tableTitle        = document.getElementById('table-title');
    connectionStatus  = document.getElementById('connection-status');
    emptyState        = document.getElementById('empty-state');
    loader            = document.getElementById('loader');
    dataTable         = document.getElementById('data-table');
    tableHead         = document.getElementById('table-head');
    tableBody         = document.getElementById('table-body');

    detectAndSetEndpoint();
    showToast('🚀 Dashboard Ready.', 'success');
    hideAll();
    
    // Vinculación explícita de eventos para nuevos módulos (Failsafe)
    document.getElementById('card-iwbk')?.addEventListener('click', () => {
        console.log("[EVENT] Clic detectado en tarjeta IWBK");
        fetchIWBK();
    });
    
    document.getElementById('card-mb52')?.addEventListener('click', () => {
        console.log("[EVENT] Clic detectado en tarjeta MB52");
        fetchMB52(true);
    });

    if (emptyState) emptyState.classList.remove('hidden');
});

/**
 * Cambia entre pestanas de la interfaz principal.
 * @param {string} tabId - ID del tab destino
 * @param {boolean} isProgrammatic - Si es true, ignora la validacion de datos (usado en extracciones)
 */
function switchTab(tabId, isProgrammatic = false) {
    // Validacion para ver metricas solo si hay datos
    if (tabId === 'metrics' && !isProgrammatic) {
        if (!globalData || globalData.length === 0) {
            alert("Primero extrae datos de SAP para ver las métricas.");
            switchTab('dashboard');
            return;
        }
    }

    // Activar/desactivar vistas
    document.querySelectorAll('.tab-view').forEach(v => {
        v.classList.remove('active');
        v.style.display = 'none';
    });
    
    const target = document.getElementById('view-' + tabId);
    if (target) {
        target.classList.add('active');
        target.style.display = 'block';
    }

    // Actualizar estado activo en el menú lateral
    const navMap = { 'dashboard': 'menu-dashboard', 'metrics': 'menu-metrics' };
    document.querySelectorAll('.nav-link').forEach(a => a.classList.remove('active'));
    const activeNav = document.getElementById(navMap[tabId]);
    if (activeNav) activeNav.classList.add('active');

    // Inicializar filtros si hay datos al entrar a metricas
    if (tabId === 'metrics' && globalData.length > 0 && !isProgrammatic) {
        populateFilterOptions();
        applyFilters();
        document.getElementById('export-actions-container')?.classList.remove('hidden');
    }
}

function hideAll() {
    loader.classList.add('hidden');
    emptyState.classList.add('hidden');
    dataTable.classList.add('hidden');
    document.getElementById('filter-container')?.classList.add('hidden');
    document.getElementById('export-actions-container')?.classList.add('hidden');
    document.getElementById('analytics-panel')?.classList.add('hidden');
    document.getElementById('finance-kpis')?.classList.add('hidden');
    document.getElementById('finance-charts-grid')?.classList.add('hidden');
    document.getElementById('sync-now-btn-container')?.classList.add('hidden');
    document.getElementById('copy-orders-btn-container')?.classList.add('hidden');
}

/**
 * Resalta visualmente el módulo activo en la UI.
 */
function activateModule(moduleId) {
    // Si hay una card action específica, podemos resaltarla
    console.log(`[UI] Activando módulo: ${moduleId}`);
}

function startStatusPolling() {
    const progressContainer = document.getElementById('progress-container');
    const progressBar = document.getElementById('progress-bar');
    const progressPercent = document.getElementById('progress-percent');
    const loaderText = document.getElementById('loader-text');
    
    if (progressContainer) progressContainer.classList.remove('hidden');
    
    statusInterval = setInterval(async () => {
        try {
            const endpointBase = activeBaseURL || 'http://127.0.0.1:8000';
            const res = await fetch(endpointBase + '/api/status');
            const data = await res.json();
            
            if (data.active || data.progress > 0) {
                if (progressBar) progressBar.style.width = data.progress + '%';
                if (progressPercent) progressPercent.textContent = data.progress + '%';
                if (data.message && loaderText) loaderText.textContent = data.message;
            }
            
            if (!data.active && data.progress === 100) {
                stopStatusPolling();
            }
        } catch (e) {
            console.warn("Error polling status:", e);
        }
    }, 2000);
}

function stopStatusPolling() {
    if (statusInterval) {
        clearInterval(statusInterval);
        statusInterval = null;
    }
}

/**
 * Extrae una lista única de números de orden (AUFNR) de cualquier dataset.
 * Maneja múltiples variantes de nombres de columna de SAP.
 */
function getOrdersFromData(dataset) {
    if (!dataset || dataset.length === 0) return [];
    
    // Lista exhaustiva de claves técnicas y descriptivas de SAP para "Orden"
    const orderKeys = [
        'AUFNR', 'ORDEN', 'Orden', 'Nº orden', 'Nº Orden', 
        'Order', 'Work Order', 'Orden de Trabajo', 'Order Number'
    ];

    return [...new Set(
        dataset.map(r => {
            for (const key of orderKeys) {
                if (r[key]) {
                    const val = String(r[key]).trim();
                    if (val && val !== '0' && val !== '00000000') return val;
                }
            }
            return '';
        }).filter(v => v !== '')
    )];
}

/**
 * Lanza la extracción IWBK usando las órdenes cargadas en el dashboard.
 */
async function fetchIWBK() {
    console.log("[UI] Ejecutando fetchIWBK...");
    // 1. Intentar obtener órdenes del dataset actual (Avisos u Órdenes previas)
    let orders = getOrdersFromData(lastFilteredData.length > 0 ? lastFilteredData : globalData);

    // 2. FALLBACK: Si no hay en el actual pero estamos en 'costos' o similar, buscar en el store de 'ordenes'
    if (orders.length === 0 && moduleStore.data['ordenes']) {
        console.log("[DATA] Usando órdenes persistentes de la sesión anterior...");
        orders = [...new Set(
            moduleStore.data['ordenes']
                .map(r => (r.AUFNR || '').trim())
                .filter(v => v !== '' && v !== '0')
        )];
    }

    if (!activeBaseURL) {
        showToast('🔴 Sin conexión al servidor SAP. Inicia el launcher primero.', 'error');
        return;
    }

    if (orders.length > 0) {
        showToast(`🛰️ Enviando ${orders.length} órdenes al robot...`, 'info');
    } else {
        showToast('⚠️ Usando datos del portapapeles...', 'warning');
    }

    // Preparar UI Inmediatamente

    // Preparar UI
    switchTab('metrics', true); // Cambiar a la pestaña de resultados sin alert
    activateModule('iwbk');
    currentView = 'iwbk';
    hideAll();
    loader.classList.remove('hidden');
    const loaderText = document.getElementById('loader-text');
    const progressBar = document.getElementById('progress-bar');
    const progressPercent = document.getElementById('progress-percent');
    if (progressBar)   progressBar.style.width = '0%';
    if (progressPercent) progressPercent.textContent = '0%';
    
    if (loaderText) {
        loaderText.textContent = orders.length > 0 
            ? `Iniciando IWBK con ${orders.length} órdenes...`
            : `Iniciando IWBK (Utilizando Portapapeles)...`;
    }
    
    tableTitle.textContent = 'Extrayendo Disponibilidad de Materiales (IWBK)...';
    connectionStatus.innerHTML = `<span class="dot blink" style="background:#22d3ee"></span> Ejecutando IWBK...`;
    connectionStatus.style.color = '#22d3ee';

    console.log(`[IWBK] Órdenes encontradas para extracción:`, orders);

    startStatusPolling();
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 960000); // 16 min

    try {
        console.log(`[IWBK] Despachando petición al servidor SAP: ${activeBaseURL}/api/pm/iwbk`);
        const response = await fetch(`${activeBaseURL}/api/pm/iwbk`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ orders }),
            signal: controller.signal
        });
        const result = await response.json();

        clearTimeout(timeoutId);
        stopStatusPolling();
        loader.classList.add('hidden');

        if (result.success) {
            // ── Filtrar filas de totales/subtotales SAP ──────────────────────
            // Las filas de subtotal/gran total que SAP agrega al final de la IWBK
            // no tienen código de material (MATNR) ni número de orden (AUFNR).
            // Sin este filtro, aparecen como "Desconocido" con cantidades astronómicas
            // que corrompen el gráfico, los KPIs y el reporte PDF.
            const rawData = result.data || [];
            const filteredData = rawData.filter(item => {
                const matnr = String(item.MATNR || '').trim();
                const aufnr = String(item.AUFNR || item.ORDEN || item.RSNUM || '').trim();
                // Mantener solo filas que tengan al menos un material O una orden
                return matnr !== '' || aufnr !== '';
            });
            const removedRows = rawData.length - filteredData.length;
            if (removedRows > 0) {
                console.log(`[IWBK] 🧹 ${removedRows} filas de totales/subtotales SAP eliminadas (sin MATNR ni AUFNR).`);
            }

            // ── Enriquecimiento IWBK con Proceso y Grupo de IW38 (JOIN por AUFNR) ────
            // Si hay datos de IW38 en memoria, hacemos un LEFT JOIN por AUFNR
            // para traer PROCESO (derivado de TPLNR) e INGRP (Grupo de Planificación).
            // Si no hay IW38 cargado, las columnas quedarán como '' (degradación elegante).
            const ordenesStore = moduleStore.data['ordenes'] || [];
            const iw38Index = {};
            if (ordenesStore.length > 0) {
                ordenesStore.forEach(r => {
                    const aufnr = String(r.AUFNR || r.ORDEN || r['Orden de Trabajo'] || '').trim();
                    if (aufnr) {
                        const tplnr = r.TPLNR || r.ILOAN || r['Ubicación Técnica'] || r['Ubicacion Tecnica'] || '';
                        const ingrp = r.INGRP || r.INGPR || r['Grupo Planificación'] || r['Grupo Planificacion'] || r['GRUPO PLANIFICACION'] || '';
                        iw38Index[aufnr] = {
                            PROCESO: getProceso(tplnr),
                            INGRP:   getGrupoNombre(ingrp)
                        };
                    }
                });
                console.log(`[IWBK] 🔗 Índice IW38 construido: ${Object.keys(iw38Index).length} órdenes disponibles para JOIN.`);
            }

            const enrichedData = filteredData.map(row => {
                const aufnr = String(row.AUFNR || row.ORDEN || '').trim();
                const match = iw38Index[aufnr] || { PROCESO: '', INGRP: '' };
                return { ...row, PROCESO: match.PROCESO, INGRP: match.INGRP };
            });

            const enrichedCount = enrichedData.filter(r => r.PROCESO && r.PROCESO !== '').length;
            console.log(`[IWBK] ✅ ${enrichedCount}/${enrichedData.length} filas enriquecidas con Proceso/Grupo.`);
            // ─────────────────────────────────────────────────────────────────────────

            globalData    = enrichedData;
            
            // Agregar dinámicamente las columnas de Proceso y Grupo en globalColumns
            let cols = [...(result.columns || [])];
            const aufnrIdx = cols.indexOf('AUFNR');
            if (aufnrIdx !== -1) {
                cols.splice(aufnrIdx + 1, 0, 'PROCESO', 'INGRP');
            } else {
                cols.push('PROCESO', 'INGRP');
            }
            globalColumns = cols;
            
            // Persistencia modular
            moduleStore.data['iwbk'] = globalData;
            moduleStore.columns['iwbk'] = globalColumns;

            resetFilters();

            tableTitle.textContent = `Disponibilidad de Materiales — IWBK (${result.data.length} registros, ${result.total_orders || orders.length} órdenes)`;
            connectionStatus.innerHTML = `<span class="dot" style="background:#22d3ee"></span> ✅ ${result.message || 'IWBK extraído'}`;
            connectionStatus.style.color = '#22d3ee';

            document.getElementById('export-actions-container').classList.remove('hidden');
            
            // Populate y Mostrar Panel de Filtros
            populateFilterOptions();
            document.getElementById('filter-container').classList.remove('hidden');

            if (result.data.length > 0) {
                applyFilters();
                dataTable.classList.remove('hidden');
                showToast(`✅ ${result.data.length} materiales extraídos de ${orders.length} órdenes`, 'success');
            } else {
                emptyState.classList.remove('hidden');
                emptyState.innerHTML = `<i class='bx bx-package' style="color:#22d3ee"></i>
                                        <p style="color:var(--text-secondary)">No se encontraron materiales pendientes para las órdenes seleccionadas.</p>`;
            }
        } else {
            emptyState.classList.remove('hidden');
            emptyState.innerHTML = `<i class='bx bx-error-circle' style="color:red"></i>
                                    <p style="color:red">IWBK Error: ${result.error}</p>`;
            connectionStatus.innerHTML = `<span class="dot" style="background:red"></span> ❌ Error IWBK`;
        }
    } catch (err) {
        clearTimeout(timeoutId);
        stopStatusPolling();
        loader.classList.add('hidden');
        emptyState.classList.remove('hidden');
        if (err.name === 'AbortError') {
            emptyState.innerHTML = `<i class='bx bx-time-five' style="color:var(--accent-orange)"></i>
                                    <p style="color:var(--text-secondary)">Timeout IWBK (16 min). Reduce el número de órdenes.</p>`;
        } else {
            emptyState.innerHTML = `<i class='bx bx-server' style="color:var(--accent-blue)"></i>
                                    <p style="color:var(--text-secondary)">Error de conexión IWBK: ${err.message}</p>`;
        }
        connectionStatus.innerHTML = `<span class="dot" style="background:var(--text-secondary)"></span> 📴 Error IWBK`;
    }
}

async function fetchMB52(forceFull = false) {
    console.log("[UI] Ejecutando fetchMB52...");
    
    let materials = [];
    if (!forceFull) {
        // 1. Intentar obtener materiales del dataset actual (contextual)
        materials = [...new Set(
            (lastFilteredData.length > 0 ? lastFilteredData : globalData)
                .map(r => (r.MATNR || '').trim())
                .filter(v => v !== '')
        )];
    }

    // 2. FALLBACK: Si no hay en el actual (ej: estamos en 'costos'), buscar en el store de 'iwbk'
    if (materials.length === 0 && moduleStore.data['iwbk']) {
        console.log("[DATA] Usando materiales persistentes del módulo IWBK...");
        materials = [...new Set(
            moduleStore.data['iwbk']
                .map(r => (r.MATNR || '').trim())
                .filter(v => v !== '')
        )];
    }

    if (!activeBaseURL) {
        showToast('🔴 Sin conexión al servidor SAP. Inicia el launcher primero.', 'error');
        return;
    }

    if (materials.length > 0) {
        showToast(`🛰️ Enviando ${materials.length} materiales al robot...`, 'info');
    } else {
        showToast('⚠️ Usando portapapeles de materiales...', 'warning');
    }

    // Navegación automática si se lanza desde el Dashboard PM
    switchTab('metrics', true);
    
    activateModule('mb52');
    currentView = 'mb52';
    hideAll();
    
    // Limpieza preventiva de estados previos
    emptyState.classList.add('hidden');
    emptyState.innerHTML = "";
    
    loader.classList.remove('hidden');
    const loaderText = document.getElementById('loader-text');
    const progressBar = document.getElementById('progress-bar');
    const progressPercent = document.getElementById('progress-percent');
    if (progressBar)   progressBar.style.width = '0%';
    if (progressPercent) progressPercent.textContent = '0%';
    if (loaderText)    loaderText.textContent = `[V15.0-MASTER-INFILTRATION] Infiltrando Menú de SAP para ${materials.length || 'Planta Completa'}...`;
    tableTitle.textContent = 'Extrayendo Stock (MB52)...';
    connectionStatus.innerHTML = `<span class="dot blink" style="background:#8b5cf6"></span> Ejecutando MB52...`;
    connectionStatus.style.color = '#8b5cf6';

    startStatusPolling();
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 960000);

    try {
        const response = await fetch(`${activeBaseURL}/api/pm/mb52`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ materials }),
            signal: controller.signal
        });
        const result = await response.json();

        clearTimeout(timeoutId);
        stopStatusPolling();
        loader.classList.add('hidden');

        if (result.success) {
            globalData    = result.data;
            globalColumns = result.columns || [];
            
            // Persistencia modular
            moduleStore.data['mb52'] = globalData;
            moduleStore.columns['mb52'] = globalColumns;

            resetFilters();

            tableTitle.textContent = `Gestión de Stock — MB52 (${result.data.length} lotes/almacenes, ${result.total_materials || materials.length} mat.)`;
            connectionStatus.innerHTML = `<span class="dot" style="background:#8b5cf6"></span> ✅ ${result.message}`;
            connectionStatus.style.color = '#8b5cf6';

            document.getElementById('export-actions-container').classList.remove('hidden');
            populateFilterOptions();
            document.getElementById('filter-container').classList.remove('hidden');

            if (result.data.length > 0) {
                applyFilters();
                dataTable.classList.remove('hidden');
                showToast(`✅ ${result.data.length} líneas de stock extraídas`, 'success');
            } else {
                emptyState.classList.remove('hidden');
                emptyState.innerHTML = `<i class='bx bx-cube' style="color:#8b5cf6"></i>
                                        <p style="color:var(--text-secondary)">No se encontró stock válido para estos materiales.</p>`;
            }
        } else {
            emptyState.classList.remove('hidden');
            const debugInfo = result.debug_trace ? `<br><small style="opacity:0.6">Diagnóstico: ${result.debug_trace}</small>` : '';
            emptyState.innerHTML = `<i class='bx bx-error-circle' style="color:red"></i>
                                    <p style="color:red">MB52 Error: ${result.error}${debugInfo}</p>`;
            connectionStatus.innerHTML = `<span class="dot" style="background:red"></span> ❌ Error MB52`;
            globalData = []; 
        }
    } catch (err) {
        clearTimeout(timeoutId);
        stopStatusPolling();
        loader.classList.add('hidden');
        emptyState.classList.remove('hidden');
        if (err.name === 'AbortError') {
            emptyState.innerHTML = `<i class='bx bx-time-five' style="color:var(--accent-orange)"></i>
                                    <p style="color:var(--text-secondary)">Timeout MB52 (16 min). Reduce el número de materiales.</p>`;
        } else {
            emptyState.innerHTML = `<i class='bx bx-server' style="color:var(--accent-blue)"></i>
                                    <p style="color:var(--text-secondary)">Error de conexión MB52: ${err.message}</p>`;
        }
        connectionStatus.innerHTML = `<span class="dot" style="background:var(--text-secondary)"></span> 📴 Error MB52`;
    }
}

async function fetchData(type, params = null) {
    console.log(`[DEBUG] fetchData llamado para: ${type}`);
    // REFUERZO INMEDIATO: Ocultar todo antes de cualquier lógica
    hideAll();
    const ap = document.getElementById('analytics-panel');
    if (ap) ap.style.setProperty('display', 'none', 'important');

    // 1. Lógica de Persistencia (Cargar desde memoria si ya existe y no hay parámetros nuevos)
    if (moduleStore.data[type] && moduleStore.data[type].length > 0 && !params) {
        console.log(`[DATA] Restaurando módulo '${type}' desde memoria...`);
        globalData = moduleStore.data[type];
        globalColumns = moduleStore.columns[type];
        currentView = type;
        
        // Navegación automática
        switchTab('metrics', true);
        
        resetFilters();
        hideAll();
        populateFilterOptions();
        
        // Actualizar título de la tabla de forma robusta
        let finalTitle = "";
        const count = globalData.length;
        if (type === 'avisos') finalTitle = `Avisos de Mantenimiento — IW21/IW28 (${count} registros)`;
        else if (type === 'ordenes') finalTitle = `Órdenes de Trabajo — IW31/IW38 (${count} registros)`;
        else if (type === 'costos') finalTitle = `Gestión de Costos — ZCO09_KO8G (${count} registros)`;
        else if (type === 'kob1') finalTitle = `Detalle de Costos — KOB1 (${count} registros)`;
        else if (type === 'iwbk') finalTitle = `Disponibilidad Materiales — IWBK (${count} registros)`;
        else if (type === 'mb52') finalTitle = `Stock de Materiales — MB52 (${count} registros)`;
        
        tableTitle.textContent = finalTitle;
        connectionStatus.innerHTML = `<span class="dot" style="background:var(--accent-green)"></span> ✅ Datos de sesión cargados.`;
        
        if (globalData.length > 0) {
            applyFilters();
            dataTable.classList.remove('hidden');
            document.getElementById('filter-container')?.classList.remove('hidden');
            document.getElementById('export-actions-container')?.classList.remove('hidden');
        }
        if (type === 'costos') document.getElementById('sync-now-btn-container')?.classList.remove('hidden');
        return;
    }

    activateModule(type);
    currentView = type;
    
    // Navegación automática
    switchTab('metrics', true);
    
    loader.classList.remove('hidden');
    
    loader.classList.remove('hidden');
    
    // Reset UI
    const loaderText = document.getElementById('loader-text');
    const progressBar = document.getElementById('progress-bar');
    const progressPercent = document.getElementById('progress-percent');
    if (progressBar) progressBar.style.width = '0%';
    if (progressPercent) progressPercent.textContent = '0%';
    if (loaderText) loaderText.textContent = "Iniciando robot en SAP...";

    let displayTitle = "";
    if (type === 'avisos') displayTitle = "Extrayendo Base de Datos Completa...";
    else if (type === 'ordenes') displayTitle = "Extrayendo Órdenes de Trabajo...";
    else if (type === 'costos') displayTitle = "Extrayendo Gestión de Costos (KO8G)...";
    else if (type === 'kob1') displayTitle = "Extrayendo Detalle de Costos (KOB1)...";

    tableTitle.textContent = displayTitle;
    connectionStatus.innerHTML = `<span class="dot blink" style="background:var(--accent-blue)"></span> Sincronizando SAP...`;
    connectionStatus.style.color = "var(--text-primary)";

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 960000); // 16 min

    // Verificar que haya un endpoint disponible
    if (!activeBaseURL) {
        loader.classList.add('hidden');
        emptyState.classList.remove('hidden');
        emptyState.innerHTML = `<i class='bx bx-wifi-off' style="color:var(--accent-orange)"></i>
                                <p style="color:var(--text-secondary)">Sin conexión al servidor SAP.</p>
                                <button class="btn btn-primary" style="margin-top:12px" onclick="openServerConfig()">
                                    <i class='bx bx-link'></i> Configurar Servidor Remoto
                                </button>`;
        connectionStatus.innerHTML = `<span class="dot" style="background:var(--accent-orange)"></span> 🔴 Sin servidor`;
        return;
    }

    try {
        let url = `${activeBaseURL}/api/pm/${type}`;
        if (params) {
            const query = new URLSearchParams(params).toString();
            url += `?${query}`;
        }

        startStatusPolling();

        const response = await fetch(url, { signal: controller.signal });
        const result = await response.json();
        
        clearTimeout(timeoutId);
        stopStatusPolling();
        loader.classList.add('hidden');
        
        if (result.success) {
            globalData = result.data;
            globalColumns = result.columns || [];
            isFastSyncActive = (type === 'costos' && params && params.fast_sync);

            // Reset filters to avoid cross-filtering between different types of data
            resetFilters();

            if (currentView === 'avisos' || currentView === 'ordenes' || currentView === 'costos' || currentView === 'kob1') {
                // Crear reverseMapping robusto para normalización (Fuzzy Matching)
                const reverseMapping = {};
                for (const [key, val] of Object.entries(columnMapping)) {
                    const normVal = normalizeSAPHdr(val);
                    if (normVal) reverseMapping[normVal] = key;
                }
                globalData = globalData.map(row => {
                    // Normalización de Cabeceras Robusta (Fuzzy Matching)
                    const rowKeys = Object.keys(row);
                    rowKeys.forEach(originalKey => {
                        const normKey = normalizeSAPHdr(originalKey);
                        const techName = reverseMapping[normKey];
                        if (techName && (row[techName] === undefined || row[techName] === "")) {
                            row[techName] = row[originalKey];
                        }
                    });

                    // NORMALIZACION ESPECIFICA PARA KOB1
                    if (currentView === 'kob1') {
                        if (!row.CEL_KTXT) {
                            row.CEL_KTXT = row.CEL_LTXT || row.KSTAR_TXT || row['Denom. clase de coste'] || row['Denominación clase de coste'] || "";
                        }
                        if (!row.OBJ_TXT) {
                            row.OBJ_TXT = row.POB_TXT || row.POBART_TXT || "";
                        }
                    }

                    if (currentView === 'costos') {
                        // Normalización Extra para campos clave de Costos
                        const sapRec = (row['REC_TXT'] || row['Txt. Receptor'] || row['Txt.breve receptor'] || row['Texto Receptor'] || row['Nombre Receptor'] || row['TXT. RECEPTOR'] || "").toString();
                        const sapRecId = (row['REC_ID'] || row['ID Receptor'] || row['Receptor'] || row['ID RECEPTOR'] || "").toString();
                        const sapSendId = (row['SEND_ID'] || row['ID Emisor'] || row['Orden'] || row['Emisor'] || row['ID EMISOR'] || "").toString();
                        const sapSendTxt = (row['SEND_TXT'] || row['Txt. Emisor'] || row['Texto breve emisor'] || row['Descripción Emisor'] || row['TXT. EMISOR'] || "").toString();

                        if (!row['REC_TXT']) row['REC_TXT'] = sapRec;
                        if (!row['REC_ID']) row['REC_ID'] = sapRecId;
                        if (!row['SEND_ID']) row['SEND_ID'] = sapSendId;
                        if (!row['SEND_TXT']) row['SEND_TXT'] = sapSendTxt;

                        const recUpper = sapRec.toUpperCase();
                        if (recUpper.includes("MOL")) row['PROCESO'] = "Molienda";
                        else if (recUpper.includes("TRIT") || recUpper.includes("CHANCA") || recUpper.includes("EXPLOT") || recUpper.includes(" TRIT ")) row['PROCESO'] = "Trituración";
                        else if (recUpper.includes("FIRA") || recUpper.includes("MINA") || recUpper.includes("EXPL")) row['PROCESO'] = "Mina";
                        else if (recUpper.includes("HOR") || recUpper.includes("CLINK")) row['PROCESO'] = "Clinkerización";
                        else if (recUpper.includes("CEME")) row['PROCESO'] = "Cemento";
                        else if (recUpper.includes("EMPAQ") || recUpper.includes("SACO")) row['PROCESO'] = "Empaque";
                        else if (recUpper.includes("ELECT") || recUpper.includes("POTEN") || recUpper.includes("VOLTAJ")) row['PROCESO'] = "Potencia y Control";
                        else if (recUpper.includes("CIVIL")) row['PROCESO'] = "Obras Civiles";
                        else if (recUpper.includes("FLOT")) row['PROCESO'] = "Flota";
                        else if (recUpper.includes("SERV") || recUpper.includes("PTAR") || recUpper.includes("AGUAS")) row['PROCESO'] = "Servicios Planta";
                        else row['PROCESO'] = "OTROS SERVICIOS PLANTA";
                        
                        row['INGRP'] = "ADMINISTRATIVO"; 
                    } else {
                        row['PROCESO'] = getProceso(row['TPLNR'] || "");
                        const grupoValue = row['INGRP'] || row['INGPR'] || "";
                        row['INGRP'] = getGrupoNombre(grupoValue);
                    }
                    return row;
                });
                populateFilterOptions();
                // Mostrar siempre el panel de filtros si hay datos (incluyendo Costos)
                document.getElementById('filter-container').classList.remove('hidden');
                if (currentView === 'costos') closeCostosModal();
            }
            
            document.getElementById('export-actions-container').classList.remove('hidden');
            
            // Guardar en el store modular para persistencia
            moduleStore.data[type] = globalData;
            moduleStore.columns[type] = globalColumns;

            let finalTitle = "";
            const count = globalData.length;
            if (currentView === 'avisos') finalTitle = `Avisos de Mantenimiento — IW21/IW28 (${count} registros)`;
            else if (currentView === 'ordenes') finalTitle = `Órdenes de Trabajo — IW31/IW38 (${count} registros)`;
            else if (currentView === 'costos') {
                finalTitle = `Gestión de Costos — ZCO09_KO8G (${count} registros)`;
                document.getElementById('sync-now-btn-container').classList.remove('hidden');
            } else if (currentView === 'kob1') {
                finalTitle = `Detalle de Costos — KOB1 (${count} registros)`;
            }

            tableTitle.textContent = finalTitle;
            
            if (result.sap_error) {
                connectionStatus.innerHTML = `<span class="dot" style="background:red"></span> ❌ Error SAP: ${result.message || "Fallo de tratamiento"}`;
                connectionStatus.style.color = "red";
            } else if (result.message && result.message.length > 0) {
                const isSuccessMsg = result.message.toLowerCase().includes("éxito");
                const msgColor = isSuccessMsg ? "var(--accent-green)" : "#f59e0b";
                const msgIcon = isSuccessMsg ? "✅" : "⚠️";
                connectionStatus.innerHTML = `<span class="dot" style="background:${msgColor}"></span> ${msgIcon} SAP: ${result.message}`;
                connectionStatus.style.color = msgColor;
            } else {
                connectionStatus.innerHTML = `<span class="dot" style="background:var(--accent-green)"></span> ✅ Éxito: Extracción de ${globalData.length} registros.`;
                connectionStatus.style.color = "var(--accent-green)";
            }
            
            if (result.data && result.data.length > 0) {
                applyFilters();
                dataTable.classList.remove('hidden');
            } else if (result.sap_error) {
                emptyState.classList.remove('hidden');
                emptyState.querySelector('p').textContent = result.message || "SAP reportó errores de tratamiento.";
            }
            
        } else {
            emptyState.classList.remove('hidden');
            emptyState.innerHTML = `<i class='bx bx-error-circle' style="color:red"></i>
                                    <p style="color:red">Fallo de Extracción: ${result.error}</p>`;
            connectionStatus.innerHTML = `<span class="dot" style="background:red"></span> ❌ Robot detenido`;
        }
    } catch (err) {
        clearTimeout(timeoutId);
        stopStatusPolling();
        loader.classList.add('hidden');
        emptyState.classList.remove('hidden');
        
        if (err.name === 'AbortError') {
            emptyState.innerHTML = `<i class='bx bx-time-five' style="color:var(--accent-orange)"></i>
                                    <p style="color:var(--text-secondary)">La extracción superó los 16 minutos (Timeout). Por favor, reduzca los filtros en SAP e intente de nuevo.</p>`;
        } else {
            emptyState.innerHTML = `<i class='bx bx-server' style="color:var(--accent-blue)"></i>
                                    <p style="color:var(--text-secondary)">Error de conexión o Servidor caído. (Detalle: ${err.message})</p>`;
        }
        connectionStatus.innerHTML = `<span class="dot" style="background:var(--text-secondary)"></span> 📴 API Apagada / Error`;
    }
}

/**
 * Normaliza una cabecera de SAP para comparación robusta (Fuzzy Matching).
 * Convierte a mayúsculas y elimina caracteres especiales.
 */
function normalizeSAPHdr(val) {
    if (!val) return "";
    return val.toString().toUpperCase().replace(/[^A-Z0-9]/g, '').trim();
}

// Diccionario de Traducción de Columnas Técnicas SAP a Español (Avisos y Órdenes)
const columnMapping = {
    'PM_SELECTED': 'Sel.',
    'QMDAT': 'Fecha de aviso',
    'QMNUM': 'Aviso',
    'AUFNR': 'Orden de Trabajo',
    'ORDEN': 'Orden de Trabajo',
    'STTXT': 'Estado Sistema',
    'STAT':  'Estado Sistema',
    'USTXT': 'Status Usuario',
    'EQUNR': 'Equipo',
    'EQKTX': 'Denominación Equipo',
    'QMTXT': 'Descripción Aviso',
    'KTEXT': 'Descripción Orden',
    'PRIOK': 'Prioridad',
    'PRIOKX': 'Prioridad',
    'INGRP': 'Grupo Planificación', 
    'INGPR': 'Grupo Planificación', 
    'ERNAM': 'Responsable (Autor)',
    'QMNAM': 'Autor Aviso',
    'TPLNR': 'Ubicación Técnica',
    'GSTRP': 'Inicio Programado',
    'GLTRP': 'Fin Programado',
    'GESPLN': 'Costo Planificado',
    'GKSTI': 'Costo Real',
    'AUART': 'Clase de Orden',
    'GEWRP': 'Peso estimado',
    'PROCESO': 'Línea de Proceso',
    'QMART': 'Clase de Aviso',
    'IWERK': 'Centro Planif.',
    'BAUTL': 'Denominación Equipo',
    'ILOAN': 'Ubicación Técnica',
    'GSTRI': 'Inicio Real',
    'GETRI': 'Fin Real',
    'GSTRS': 'Inicio Extremo (Real)',
    'GETRS': 'Fin Extremo (Real)',
    'FSAVD': 'Inicio Extremo',
    'SSAVD': 'Fin Extremo',
    'WERKS': 'Centro',
    'KOSTL': 'Centro de Coste',

    // ── IWBK: Disponibilidad de Materiales ──────────────────────────────────
    'LIGHTS':  'Disponibilidad',
    'VORNR':   'Operación',
    'LTXA1':   'Texto Breve Operación',
    'POSNN':   'Posición',
    'POSNR':   'Posición',
    'MATNR':   'Material',
    'MATXT':   'Descripción Material',
    'MAKTX':   'Descripción Material',
    'BDMNG':   'Cant. Necesaria',
    'ENMNG':   'Cant. Tomada',
    'VMENG':   'Cant. Verificada',
    'MEINS':   'UM Base',
    'BSNUM':   'Nro Reserva',
    'BERID':   'Centro Planif.',

    // ── KOB1: Partidas Individuales de Coste ─────────────────────────────────
    'KSTAR':     'Clase de coste',
    'WTGBTR':    'Valor Mano de Obra',
    'WKFBTR':    'Valor Mano de Obra',
    'WKVBTR':    'Valor Materiales y Servicio',
    'WKG001':    'Valor Mano de Obra',
    'WKG_0':     'Valor Mano de Obra',
    'VALOR MONEDA CO': 'Valor Mano de Obra',
    'VALOR/MON.INF.': 'Valor Total Mtto',
    'VAL.F/MON.SO.CO': 'Valor Mano de Obra',
    'VALOR VAR./MON.SOC.CO': 'Valor Materiales y Servicio',
    'MEINB':     'UM',
    'BELNR':     'Número documento',
    'BUZEI':     'Posición',
    'BLDAT':     'Fecha documento',
    'BUDAT':     'Fecha contabilización',
    'GKONT':     'Cta. contrapartida',
    'GKONT_TXT': 'Denom. cta. contrapartida',
    'AWREF':     'Número doc. ref.',
    'OBJ_TXT':   'Denominación del objeto',
    'USNAM':     'Usuario',
    'CPUDT':     'Fecha Registro',
    'CPUTM':     'Hora Registro',
    'EBELN':     'Documento compras',
    'EBELP':     'Posición pedido',
    'SGTXT':     'Texto segmentación',
    'BW_TART':   'Tipo valor',
    'WRGBTR':    'Valor Total Mtto',
    'MBGBTR':    'Cantidad total reg.',
    'MEINH':     'Ud. cantidad contab.',
    'Val.f/mon.so.CO': 'Valor Mano de Obra',
    'Valor var./mon.soc.CO': 'Valor Materiales y Servicio',
    'Valor/mon.inf.': 'Valor Total Mtto',
    'GKONT_KTXT': 'Denom. cuenta contrapartida',
    'CEL_KTXT':  'Denom. clase de coste',
    'CEL_LTXT':  'Denom. clase de coste',
    'REFBN':     'Número doc. ref.',
    'OBJID':     'ID Objeto',
    'UOBID':     'ID Objeto Superior',
    'MAT_TXT':   'Texto material',
    'BLTXT':     'Texto cabecera doc.',
    'EBTXT':     'Texto de pedido',
    'POB_TXT':   'Texto objeto',
    'UOB_TXT':   'Texto objeto sup.',
    'POBID':     'ID Objeto Pos.',
    'POBART_TXT': 'Tipo objeto',
    'PSCOPE':    'Clase objeto interl.',
    'STOKZ':     'Anulado',
    'PERIO':     'Periodo',
    'MEGBTR':    'Cantidad total',
    'GKONT_LTXT': 'Denom. cuenta contrapartida',
    'PLNBEZ':  'Material Plan',
    'EKGRP':   'Grupo Compras',
    'LGPLA':   'Posición Almacén',
    'LGTYP':   'Tipo Almacén',
    'LGORT':   'Almacén',
    'CHARG':   'Lote',
    'WEMPF':   'Receptor Merc.',
    'RSNUM':   'Nro Reserva',
    'RSPOS':   'Pos. Reserva',
    'BWART':   'Clase Movimiento',
    'DISPO':   'MRP',
    'KNTTP':   'Indicador Cuenta',
    'RSART':   'Tipo Pedido',
    
    // ── MB52: Reporte de Stock ──────────────────────────────────
    'LABST':   'Libre Utilización',
    'SALK3':   'Valor Libre Util.',
    'MTART':   'Tipo Material',
    'ANFNR':   'Nro Solicitud',
    'ANFPS':   'Pos. Solicitud',
    'EBELN':   'Orden Compra',
    'EBELP':   'Pos. OC',
    'PSPNR':   'Proyecto',
    'XLOEK':   'Bloqueado',

    // ── MATCH IWBK x MB52 ──────────────────────────────────
    '_MATCH_STATUS':  'Estado Match',
    'LABST_MB52':     'Stock Libre (MB52)',
    'SALK3_MB52':     'Valor Stock (MB52)',
    'LGORT_MB52':     'Almacenes Stock',
    'WERKS_MB52':     'Centro MB52',
    'MEINS_MB52':     'UM (MB52)',
    'STOCK_OK':       '¿Disponible?',
    'STOCK_DELTA':    'Diferencia Stock',

    // ── Gestión de Costos (ZCO09_KO8G) ─────────────────────────────────────
    'FECHA_CONTABLE': 'Período',
    'COST_PLAN': 'Presupuesto Planeado',
    'COST_REAL': 'Gasto Realizado',
    'DEVIATION': 'Desviación (%)',
    'GL_DESC':   'Cuenta Contable',
    'SEND_ID':   'ID Emisor',
    'SEND_TXT':  'Txt. Emisor',
    'REC_ID':    'ID Receptor',
    'REC_TXT':   'Txt. Receptor',
    'WKG_0':     'Valor Moneda CO',
    'WAERS':     'Moneda',

    // ── Campos genéricos de equipos (IE01/IE03) ──────────────────────────────
    'EQTYP': 'Tipo Equipo',
    'EQART': 'Clase Equipo',
    'HERST': 'Fabricante',
    'SERGE': 'Nro Serie Fabricante',
    'BAUJJ': 'Año Construcción',
    'HERLD': 'País Origen',
    'ANSDT': 'Fecha Activación',
    'GDLGRP': 'Grupo Plan Mantenimiento',
    'DATAB': 'Válido Desde',
    'LRMEI': 'UM Planificación',
    'NETPR': 'Precio Neto'
};


/**
 * Extrae el mes de una fecha SAP (DD.MM.YYYY) para el cronograma de inversión.
 */
function getMes(fechaStr) {
    if (!fechaStr || fechaStr === "00.00.0000") return null;
    const parts = fechaStr.split('.');
    if (parts.length < 2) return null;
    const mesIdx = parseInt(parts[1]) - 1;
    const months = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"];
    return months[mesIdx] || null;
}

/**
 * Unificación de extracción de valores financieros (Plan vs Real)
 * Basado en las columnas técnicas de SAP IW38 (Órdenes) y KO8G (Costos)
 */
function getFinanceValues(item) {
    // 1. Determinar Presupuesto (Planificado)
    // Para KO8G: COST_PLAN. Para IW38: GESPLN (Costo Planificado)
    const budgetRaw = item.COST_PLAN || item.GESPLN || 0;
    
    // 2. Determinar Ejecución (Real)
    // Para KO8G: COST_REAL o 'VALOR MONEDA CO'. Para IW38: GKSTI (Costo Real)
    // Agregamos variaciones comunes de ZCO09
    const execRaw = item.COST_REAL || item['VALOR MONEDA CO'] || item['Valor moneda CO'] || 
                    item['Valor Moneda CO'] || item['Val/MonS-C'] || item['Valor/moneda CO'] ||
                    item.GKSTI || item.WKG001 || item.WKG_0 || 0;
    
    const parse = (val) => {
        if (!val || val === "0" || val === "0.00") return 0;
        let s = String(val).replace(/[$$\s]/g, '');
        
        // Manejo flexible de formatos SAP: 4.811.203,50 (ES) vs 4,811,203.50 (US)
        if (s.includes(',') && s.includes('.')) {
            if (s.indexOf(',') > s.indexOf('.') || s.split('.').length > 2) {
                s = s.replace(/\./g, '').replace(',', '.');
            } else {
                s = s.replace(/,/g, '');
            }
        } else if (s.includes(',')) {
            s = s.replace(',', '.');
        } else if (s.split('.').length > 2) {
            s = s.replace(/\./g, '');
        }
        return parseFloat(s) || 0;
    };
    
    return {
        budget: parse(budgetRaw),
        exec: parse(execRaw)
    };
}

const currencyFormatter = new Intl.NumberFormat('es-CO', {
    style: 'currency',
    currency: 'COP',
    minimumFractionDigits: 0,
    maximumFractionDigits: 0
});

/**
 * Formatea un número con separadores de miles y opcionalmente con signo de moneda.
 */
function formatNumber(val, isCurrency = false) {
    const n = parseFloat(val);
    if (isNaN(n)) return isCurrency ? "$ 0" : "0";
    if (isCurrency) {
        return currencyFormatter.format(n).replace("COP", "$").trim();
    }
    return new Intl.NumberFormat('es-CO').format(n);
}

/**
 * Formateador Experto para KPIs: Abrevia montos grandes para estética premium.
 * Ejemplo: 1.200.000 -> $ 1.2M
 */
function formatCurrencyExpert(val) {
    const n = Math.abs(parseFloat(val));
    if (isNaN(n)) return "$ 0";
    const sign = val < 0 ? "-" : "";
    
    if (n >= 1000000000) return `${sign}$ ${(n / 1000000000).toFixed(1)}B`;
    if (n >= 1000000) return `${sign}$ ${(n / 1000000).toFixed(1)}M`;
    if (n >= 1000) return `${sign}$ ${(n / 1000).toFixed(0)}k`;
    
    return `${sign}` + formatNumber(n, true);
}

/**
 * Asigna el nombre del proceso basado en el Prefijo de Ubicación Técnica (TPLNR).
 * Reglas de la imagen de referencia (Sábado 28 Marzo).
 */
function getProceso(tplnr) {
    if (!tplnr) return "SIN ASIGNAR";
    const t = String(tplnr).toUpperCase();

    // Mapeo detallado por prefijos prioritarios
    if (t.startsWith("FL-P")) return "Flota Planta Suesca";
    if (t.startsWith("FL-V")) return "Trituración";
    if (t.startsWith("FL-F")) return "Mina";
    if (t.startsWith("FL"))   return "Flota Livianos";
    
    if (t.startsWith("PS-2")) return "Prehomogenización";
    if (t.startsWith("PS-3")) return "Crudo";
    if (t.startsWith("PS-4")) return "Clinkerización";
    if (t.startsWith("PS-5")) return "Cemento";
    if (t.startsWith("PS-6")) return "Empaque";
    if (t.startsWith("PS-8")) return "Obras Civiles";
    if (t.startsWith("PS-D")) return "Servicios Planta";
    if (t.startsWith("PS-E")) return "Potencia Eléctrica y Control";
    if (t.startsWith("PS-H")) return "Control Calidad";
    if (t.startsWith("PS-J")) return "Equipo Movil";
    if (t.startsWith("PS-L")) return "Carbón";
    if (t.startsWith("PS-M")) return "Ptar";
    if (t.startsWith("PS-N")) return "Petar";
    if (t.startsWith("PS-U")) return "Planta Mezclado";
    if (t.startsWith("PS"))   return "Planta Suesca";
    
    if (t.startsWith("PT"))   return "Planta Tocancipa";

    // Fallbacks genéricos
    if (t.includes("CHANC")) return "Trituración";
    if (t.includes("MOL")) return "Molienda";
    if (t.includes("HOR")) return "Clinkerización";
    if (t.includes("EMP")) return "Empaque";

    return "OPERACIONES PLANTA";
}


/**
 * Mapeo de Grupo de Planificación (INGRP) a Nombres Profesionales.
 */
function getGrupoNombre(id) {
    if (!id) return "GENERAL";
    const g = String(id).trim();
    
    // Si ya tiene el prefijo "GRUPO ", no agregarlo de nuevo
    if (g.toUpperCase().startsWith("GRUPO ")) return g;

    const mapping = {
        "100": "Mecánico",
        "200": "Eléctrico",
        "300": "Instrumentista",
        "400": "Calidad",
        "500": "Equipos Móviles",
        "600": "Confiabilidad",
        "700": "Minas",
        "800": "Flota"
    };
    return mapping[g] || `GRUPO ${g}`;
}

// Global filter state
let selectedFilters = {
    proceso: [],
    grupo: [],
    autor: [],
    clase: [],
    orden: [],
    status: [],
    inicio: [],
    fin: []
};


function toggleMultiSelect(header) {
    const parent = header.parentElement;
    parent.classList.toggle('open');
    
    // Close on click outside
    const controller = new AbortController();
    window.addEventListener('click', (e) => {
        if (!parent.contains(e.target)) {
            parent.classList.remove('open');
            controller.abort();
        }
    }, { signal: controller.signal });
}

/**
 * Población dinámica de los filtros desplegables.
 * @param {boolean} useFiltered - Si es true, usa el dataset filtrado actual para poblar las opciones (cascada).
 * @param {object} selNormalized - Filtros normalizados para cross-filtering (opcional).
 * @param {string} searchTerm - Término de búsqueda global (opcional).
 */
function populateFilterOptions(useFiltered = false, selNormalized = null, searchTerm = "") {
	let filters = [];
	const sourceData = (useFiltered && !selNormalized) ? lastFilteredData : globalData;

	// Reset de visibilidad para todos los contenedores antes de aplicar lógica de módulo
	const containers = [
		'proceso-filter-container', 'grupo-filter-container', 'autor-filter-container', 
		'clase-filter-container', 'orden-filter-container', 'status-filter-container',
		'inicio-filter-container', 'fin-filter-container'
	];
	containers.forEach(id => {
		const el = document.getElementById(id);
		if (el) el.style.display = 'flex'; 
	});

    // Mostrar barra global por defecto (se ocultará específicamente en KOB1)
    const filterBar = document.getElementById('filter-container');
    if (filterBar) filterBar.classList.remove('hidden');

    // Reset de Inteligencia Analítica por defecto
    const intelContainer = document.getElementById('intelligence-container');
    if (intelContainer) intelContainer.style.display = 'none';

	// El buscador de texto se mantiene oculto por defecto

	const textFilter = document.getElementById('text-filter-container');
	if (textFilter) textFilter.style.display = 'none';
	
	// Reset chart containers visibility
	const mainGrid = document.getElementById('analytics-grid-main');
	if (mainGrid) mainGrid.style.display = 'grid';




	// Reset Match KPI Banner
	const matchBanner = document.getElementById('match-kpi-banner');
	if (matchBanner) {
		if (currentView === 'match') {
			matchBanner.style.display = 'block';
		} else {
			matchBanner.style.display = 'none';
		}
	}
	
	// Reset active quick filter if not in match view
	if (currentView !== 'match') activeQuickFilter = null;

	if (currentView === 'costos') {
		// Mostrar/Ocultar Contenedor de Inteligencia Analítica
		const intelContainer = document.getElementById('intelligence-container');
		if (intelContainer) intelContainer.style.display = 'block';

		const recKey = 'REC_TXT';

		const recIdKey = 'REC_ID';
		const sendIdKey = 'SEND_ID';
		const sendTxtKey = 'SEND_TXT';

		filters = [
			{ key: 'PROCESO', dropdown: 'proceso-dropdown', updateFn: 'updateProcesoFilter', labelId: 'proceso-label', default: 'Filtrar Proceso...', mapKey: 'proceso' },
			{ key: 'REC_TXT', dropdown: 'grupo-dropdown', updateFn: 'updateGrupoFilter', labelId: 'grupo-label', default: 'Filtrar Receptor...', mapKey: 'grupo' },
			{ key: 'REC_ID', dropdown: 'autor-dropdown', updateFn: 'updateAutorFilter', labelId: 'autor-label', default: 'Filtrar ID Receptor...', mapKey: 'autor' },
			{ key: 'SEND_ID', dropdown: 'clase-dropdown', updateFn: 'updateClaseFilter', labelId: 'clase-label', default: 'Filtrar Emisor...', mapKey: 'clase' },
			{ key: 'SEND_TXT', dropdown: 'status-dropdown', updateFn: 'updateStatusFilter', labelId: 'status-label', default: 'Filtrar Descripción...', mapKey: 'status' }
		];
		
		const iconMappings = {
			'icon-proceso': 'bx bx-line-chart-down',
			'icon-grupo': 'bx bx-building-house',
			'icon-autor': 'bx bx-id-card',
			'icon-clase': 'bx bx-package',
			'icon-status': 'bx bx-detail'
		};
		const labelMappings = {
			'lbl-proceso': 'Unidad de Negocio:',
			'lbl-grupo': 'Receptor de Gasto:',
			'lbl-autor': 'C. Costo / Orden Rec.:',
			'lbl-clase': 'Orden Emisora:',
			'lbl-status': 'Descripción de Orden:'
		};

		Object.entries(iconMappings).forEach(([id, cls]) => { if (document.getElementById(id)) document.getElementById(id).className = cls; });
		Object.entries(labelMappings).forEach(([id, text]) => { if (document.getElementById(id)) document.getElementById(id).textContent = text; });

		// Ocultar lo que NO aplica a Costos
		if (document.getElementById('orden-filter-container')) document.getElementById('orden-filter-container').style.display = 'none';
		if (document.getElementById('text-filter-container')) document.getElementById('text-filter-container').style.display = 'none';

        // Mostrar barra global para Costos
        if (document.getElementById('filter-container')) document.getElementById('filter-container').classList.remove('hidden');

	} else if (currentView === 'kob1') {
		filters = [
			{ key: 'OBJ_TXT', dropdown: 'proceso-dropdown', updateFn: 'updateProcesoFilter', labelId: 'proceso-label', default: 'Filtrar Orden...' },
			{ key: 'CEL_KTXT', dropdown: 'grupo-dropdown', updateFn: 'updateGrupoFilter', labelId: 'grupo-label', default: 'Filtrar Cuentas/Clases...' }
		];

		const iconMappings = {
			'icon-proceso': 'bx bx-wrench',
			'icon-grupo': 'bx bx-coin-stack'
		};
		const labelMappings = {
			'lbl-proceso': 'Orden Trabajo:',
			'lbl-grupo': 'Clase de Coste:'
		};

		Object.entries(iconMappings).forEach(([id, cls]) => { if (document.getElementById(id)) document.getElementById(id).className = cls; });
		Object.entries(labelMappings).forEach(([id, text]) => { if (document.getElementById(id)) document.getElementById(id).textContent = text; });

		if (document.getElementById('autor-filter-container')) document.getElementById('autor-filter-container').style.display = 'none';
		if (document.getElementById('clase-filter-container')) document.getElementById('clase-filter-container').style.display = 'none';
		if (document.getElementById('status-filter-container')) document.getElementById('status-filter-container').style.display = 'none';
		if (document.getElementById('orden-filter-container')) document.getElementById('orden-filter-container').style.display = 'none';
		if (document.getElementById('text-filter-container')) document.getElementById('text-filter-container').style.display = 'none';
        
        // Hide global filter bar for KOB1 totally
        const filterBar = document.getElementById('filter-container');
        if (filterBar) filterBar.style.display = 'none';

		const chartsContainer = document.querySelector('.charts-container');
        if (chartsContainer) chartsContainer.style.setProperty('display', 'none', 'important');
        // kob1-pivot-panel is shown via initKob1Pivot() called from updateMetrics after data loads

	} else if (currentView === 'iwbk') {
        if (document.getElementById('filter-container')) document.getElementById('filter-container').classList.remove('hidden');
        // Detectar si hay enriquecimiento IW38 disponible (Proceso/Grupo)
        const hasIW38Enrichment = globalData.length > 0 && globalData.some(r => r.PROCESO && r.PROCESO !== '');
		filters = [
			{ key: 'PROCESO', dropdown: 'proceso-dropdown', updateFn: 'updateProcesoFilter', labelId: 'proceso-label', default: 'Filtrar Proceso...' },
			{ key: 'INGRP',   dropdown: 'grupo-dropdown',   updateFn: 'updateGrupoFilter',   labelId: 'grupo-label',   default: 'Filtrar Grupo...' },
			{ key: 'AUFNR',   dropdown: 'clase-dropdown',   updateFn: 'updateClaseFilter',   labelId: 'clase-label',   default: 'Filtrar Orden...' },
			{ key: 'FSAVD',   dropdown: 'inicio-dropdown',  updateFn: 'updateInicioFilter',  labelId: 'inicio-label',  default: 'Mostrar Todos' },
			{ key: 'SSAVD',   dropdown: 'fin-dropdown',     updateFn: 'updateFinFilter',     labelId: 'fin-label',     default: 'Mostrar Todos' }
		];

		const iconMappings = {
			'icon-proceso': 'bx bx-sitemap',
			'icon-grupo':   'bx bx-group',
			'icon-clase':   'bx bx-wrench',
			'icon-inicio':  'bx bx-calendar-event',
			'icon-fin':     'bx bx-calendar-check'
		};
		const labelMappings = {
			'lbl-proceso': 'Proceso:',
			'lbl-grupo':   'Grupo Planif.:',
			'lbl-clase':   'Orden de Trabajo:',
			'lbl-inicio':  'Inicio Extremo:',
			'lbl-fin':     'Fin Extremo:'
		};

		Object.entries(iconMappings).forEach(([id, cls]) => { if (document.getElementById(id)) document.getElementById(id).className = cls; });
		Object.entries(labelMappings).forEach(([id, text]) => { if (document.getElementById(id)) document.getElementById(id).textContent = text; });

		// Mostrar filtros de IWBK — Proceso y Grupo solo si hay datos IW38 enriquecidos
		if (document.getElementById('proceso-filter-container')) document.getElementById('proceso-filter-container').style.display = hasIW38Enrichment ? 'flex' : 'none';
		if (document.getElementById('grupo-filter-container'))   document.getElementById('grupo-filter-container').style.display   = hasIW38Enrichment ? 'flex' : 'none';
		if (document.getElementById('clase-filter-container'))   document.getElementById('clase-filter-container').style.display   = 'flex';
		if (document.getElementById('inicio-filter-container'))  document.getElementById('inicio-filter-container').style.display  = 'flex';
		if (document.getElementById('fin-filter-container'))     document.getElementById('fin-filter-container').style.display     = 'flex';
		// Ocultar filtros que no aplican en IWBK
		if (document.getElementById('autor-filter-container'))   document.getElementById('autor-filter-container').style.display   = 'none';
		if (document.getElementById('orden-filter-container'))   document.getElementById('orden-filter-container').style.display   = 'none';
		if (document.getElementById('status-filter-container'))  document.getElementById('status-filter-container').style.display  = 'none';
		if (document.getElementById('text-filter-container'))    document.getElementById('text-filter-container').style.display    = 'flex';

	} else if (currentView === 'mb52') {
        if (document.getElementById('filter-container')) document.getElementById('filter-container').classList.remove('hidden');
		filters = [
			{ key: 'MAKTX', dropdown: 'proceso-dropdown', updateFn: 'updateProcesoFilter', labelId: 'proceso-label', default: 'Filtrar Descripción...' },
			{ key: 'LGORT', dropdown: 'grupo-dropdown', updateFn: 'updateGrupoFilter', labelId: 'grupo-label', default: 'Filtrar Almacén...' },
			{ key: 'MATNR', dropdown: 'clase-dropdown', updateFn: 'updateClaseFilter', labelId: 'clase-label', default: 'Filtrar Código...' }
		];

		const iconMappings = {
			'icon-proceso': 'bx bx-info-circle',
			'icon-grupo': 'bx bx-building-house',
			'icon-clase': 'bx bx-package'
		};
		const labelMappings = {
			'lbl-proceso': 'Descripción Material:',
			'lbl-grupo': 'Almacén:',
			'lbl-clase': 'Código Material:'
		};

		Object.entries(iconMappings).forEach(([id, cls]) => { if (document.getElementById(id)) document.getElementById(id).className = cls; });
		Object.entries(labelMappings).forEach(([id, text]) => { if (document.getElementById(id)) document.getElementById(id).textContent = text; });

		if (document.getElementById('autor-filter-container')) document.getElementById('autor-filter-container').style.display = 'none';
		if (document.getElementById('orden-filter-container')) document.getElementById('orden-filter-container').style.display = 'none';
		if (document.getElementById('status-filter-container')) document.getElementById('status-filter-container').style.display = 'none';
		if (document.getElementById('text-filter-container')) document.getElementById('text-filter-container').style.display = 'flex';

	} else if (currentView === 'match') {
		// Cruce IWBK x MB52
		filters = [
			{ key: 'MAKTX', dropdown: 'proceso-dropdown', updateFn: 'updateProcesoFilter', labelId: 'proceso-label', default: 'Filtrar Material...' },
			{ key: 'LGORT_MB52', dropdown: 'grupo-dropdown', updateFn: 'updateGrupoFilter', labelId: 'grupo-label', default: 'Filtrar Almacén...' },
			{ key: 'LTXA1', dropdown: 'autor-dropdown', updateFn: 'updateAutorFilter', labelId: 'autor-label', default: 'Filtrar Operación...' },
			{ key: 'STTXT', dropdown: 'orden-dropdown', updateFn: 'updateOrdenFilter', labelId: 'orden-label', default: 'Filtrar Estado Sistema...' }
		];

		const iconMappings = {
			'icon-proceso': 'bx bx-package',
			'icon-grupo': 'bx bx-building-house',
			'icon-autor': 'bx bx-message-square-detail',
			'icon-orden': 'bx bx-wrench'
		};
		const labelMappings = {
			'lbl-proceso': 'Material:',
			'lbl-grupo': 'Almacén:',
			'lbl-autor': 'Texto Operación:',
			'lbl-orden-filter': 'Estado Sistema:'
		};

		Object.entries(iconMappings).forEach(([id, cls]) => { if (document.getElementById(id)) document.getElementById(id).className = cls; });
		Object.entries(labelMappings).forEach(([id, text]) => { if (document.getElementById(id)) document.getElementById(id).textContent = text; });

		if (document.getElementById('clase-filter-container')) document.getElementById('clase-filter-container').style.display = 'none';
		if (document.getElementById('status-filter-container')) document.getElementById('status-filter-container').style.display = 'none';
		if (document.getElementById('orden-filter-container')) document.getElementById('orden-filter-container').style.display = 'flex';
		if (document.getElementById('text-filter-container')) document.getElementById('text-filter-container').style.display = 'flex';
		
		// Hide the operational charts
		const chartsContainer = document.querySelector('.charts-container');
		if (chartsContainer) chartsContainer.style.display = 'none';

	} else {
		// Avisos y Órdenes de Trabajo (Mantenimiento)
		const authorKey = currentView === 'avisos' ? 'QMNAM' : 'ERNAM';
		
		filters = [
			{ key: 'PROCESO', dropdown: 'proceso-dropdown', updateFn: 'updateProcesoFilter', labelId: 'proceso-label', default: 'Filtrar Proceso...' },
			{ key: 'INGRP', dropdown: 'grupo-dropdown', updateFn: 'updateGrupoFilter', labelId: 'grupo-label', default: 'Filtrar Grupo...' },
			{ key: authorKey, dropdown: 'autor-dropdown', updateFn: 'updateAutorFilter', labelId: 'autor-label', default: 'Filtrar Autor...' },
			{ key: 'STTXT', dropdown: 'orden-dropdown', updateFn: 'updateOrdenFilter', labelId: 'orden-label', default: 'Filtrar Estado...' }
		];
		// El filtro de Clase Orden solo es para Órdenes. 
		// En Avisos, re-utilizamos el contenedor de Status para filtrar por Fecha (QMDAT).
		if (currentView === 'ordenes') {
			filters.push({ key: 'AUART', dropdown: 'clase-dropdown', updateFn: 'updateClaseFilter', labelId: 'clase-label', default: 'Filtrar Clase...' });
			filters.push({ key: 'USTXT', dropdown: 'status-dropdown', updateFn: 'updateStatusFilter', labelId: 'status-label', default: 'Filtrar Status...' });
			if (document.getElementById('clase-filter-container')) document.getElementById('clase-filter-container').style.display = 'flex';
			if (document.getElementById('status-filter-container')) document.getElementById('status-filter-container').style.display = 'flex';
			if (document.getElementById('inicio-filter-container')) document.getElementById('inicio-filter-container').style.display = 'flex';
			if (document.getElementById('fin-filter-container')) document.getElementById('fin-filter-container').style.display = 'flex';
			
			// Añadir filtros de fecha para Órdenes
			filters.push({ key: 'GSTRP', dropdown: 'inicio-dropdown', updateFn: 'updateInicioFilter', labelId: 'inicio-label', default: 'Filtrar Inicio...' });
			filters.push({ key: 'GLTRP', dropdown: 'fin-dropdown', updateFn: 'updateFinFilter', labelId: 'fin-label', default: 'Filtrar Fin...' });

			// Reset Label e Icono para Status Usuario
			const iconStatus = document.getElementById('icon-status');
			const lblStatus = document.getElementById('lbl-status');
			if (iconStatus) iconStatus.className = 'bx bx-id-card';
			if (lblStatus) lblStatus.textContent = 'Status Usuario:';
		} else {
			if (document.getElementById('clase-filter-container')) document.getElementById('clase-filter-container').style.display = 'none';
			if (document.getElementById('inicio-filter-container')) document.getElementById('inicio-filter-container').style.display = 'none';
			if (document.getElementById('fin-filter-container')) document.getElementById('fin-filter-container').style.display = 'none';
			
			// Activar filtro de Fecha para Avisos
			filters.push({ key: 'QMDAT', dropdown: 'status-dropdown', updateFn: 'updateStatusFilter', labelId: 'status-label', default: 'Filtrar Fecha...' });
			if (document.getElementById('status-filter-container')) document.getElementById('status-filter-container').style.display = 'flex';
			
			// Cambiar Label e Icono para Fecha
			const iconStatus = document.getElementById('icon-status');
			const lblStatus = document.getElementById('lbl-status');
			if (iconStatus) iconStatus.className = 'bx bx-calendar';
			if (lblStatus) lblStatus.textContent = 'Fecha Aviso:';
		}
	}

	filters.forEach(f => {
		// CROSS-FILTERING: Para cada dropdown en el módulo de Costos, 
		// calculamos qué opciones están disponibles basándonos en los DEMÁS filtros activos.
		let dataForThisFilter = sourceData;
		if (useFiltered && selNormalized && currentView === 'costos' && f.mapKey) {
			const otherFilters = { ...selNormalized, [f.mapKey]: [] }; // Ignorar selección propia para este dropdown
			dataForThisFilter = globalData.filter(item => isItemMatch(item, otherFilters, searchTerm));
		}

		let uniqueVals = [...new Set(dataForThisFilter.map(item => {
			if (currentView === 'iwbk') {
				// Proceso y Grupo vienen del enriquecimiento IW38
				if(f.key === 'PROCESO') return item.PROCESO || null;
				if(f.key === 'INGRP')   return item.INGRP   || null;
				if(f.key === 'AUFNR') return item.AUFNR || item.ORDEN || null;
				// Fechas extremas agrupadas por Mes-Año
				if(f.key === 'FSAVD') return getMonthYearGrouping(item.FSAVD || item['Inicio Extremo'] || item['INICIO EXTREMO']);
				if(f.key === 'SSAVD') return getMonthYearGrouping(item.SSAVD || item['Fin Extremo']   || item['FIN EXTREMO']);
			}
			if (currentView === 'avisos' && f.key === 'QMDAT') {
				return getMonthYearGrouping(item.QMDAT);
			}
			if (currentView === 'ordenes' && (f.key === 'GSTRP' || f.key === 'GLTRP')) {
				return getMonthYearGrouping(item[f.key]);
			}
			return item[f.key];
		}))].filter(v => v !== null && v !== undefined && v !== "");

		// Salvaguarda para Costos: Si la clave técnica está vacía, intentar con etiquetas originales de SAP
		if (uniqueVals.length === 0 && currentView === 'costos') {
			uniqueVals = [...new Set(dataForThisFilter.map(item => {
				if (f.key === 'REC_TXT') return item['TXT. RECEPTOR'] || item['Receptor'];
				if (f.key === 'REC_ID') return item['ID RECEPTOR'] || item['Receptor'];
				if (f.key === 'SEND_ID') return item['ID EMISOR'] || item['Orden'];
				if (f.key === 'SEND_TXT') return item['TXT. EMISOR'] || item['Txt.breve emisor'];
				return null;
			}))].filter(v => v !== null && v !== undefined && v !== "");
		}

		const dropdown = document.getElementById(f.dropdown);
		if (!dropdown) return;

		if (useFiltered && currentView === 'costos') {
			// Cascada optimizada para Costos con Cross-Filtering: Ocultar/Mostrar opciones existentes
			const options = dropdown.querySelectorAll('.multi-option');
			if (options.length > 0) {
				const uniqueSet = new Set(uniqueVals.map(v => String(v).toUpperCase()));
				const currentSelection = (selNormalized ? selNormalized[f.mapKey] : []) || [];
				const selSet = new Set(currentSelection);
				
				let visibleCount = 0;
				options.forEach(opt => {
					const cb = opt.querySelector('input');
					if (cb) {
						const val = String(cb.value).toUpperCase();
						// Mostrar si es compatible con otros filtros O si ya está seleccionado
						const shouldShow = uniqueSet.has(val) || selSet.has(val);
						opt.style.display = shouldShow ? 'flex' : 'none';
						if (shouldShow) visibleCount++;
					}
				});
				// Si por alguna razón la cascada oculta TODO, forzar visibilidad total
				if (visibleCount === 0) options.forEach(opt => opt.style.display = 'flex');
				return; 
			}
		}

		// Población completa (Solo si tenemos datos para poblar)
		if (uniqueVals.length > 0) {
			const currentChecked = Array.from(dropdown.querySelectorAll('input:checked')).map(i => i.value.toUpperCase());
			dropdown.innerHTML = "";
			
			if (f.key === 'STTXT' && currentView !== 'costos' && currentView !== 'iwbk') {
				const isSelected = currentChecked.includes("SIN_ORDEN");
				const divSO = document.createElement('div');
				divSO.className = "multi-option";
				divSO.innerHTML = `<input type="checkbox" value="SIN_ORDEN" onchange="updateOrdenFilter(this)" ${isSelected ? 'checked' : ''}> <span style="color:var(--accent-orange)">[!] Sin Orden</span>`;
				dropdown.appendChild(divSO);
			}

			uniqueVals.sort().forEach(val => {
				const isSelected = currentChecked.includes(String(val).toUpperCase());
				const div = document.createElement('div');
				div.className = "multi-option";
				div.innerHTML = `<input type="checkbox" value="${val}" onchange="${f.updateFn}(this)" ${isSelected ? 'checked' : ''}> <span>${val}</span>`;
				dropdown.appendChild(div);
			});
		}
		
		const label = document.getElementById(f.labelId);
		const currentSelected = Array.from(dropdown.querySelectorAll('input:checked')).length;
		if (label && currentSelected === 0) label.textContent = f.default;
	});
}

function updateProcesoFilter(checkbox) { updateFilterArray('proceso', checkbox, 'proceso-label', 'Seleccionar Procesos...'); }
function updateGrupoFilter(checkbox) { updateFilterArray('grupo', checkbox, 'grupo-label', 'Mostrar Todos'); }
function updateAutorFilter(checkbox) { updateFilterArray('autor', checkbox, 'autor-label', 'Mostrar Todos'); }
function updateClaseFilter(checkbox) { updateFilterArray('clase', checkbox, 'clase-label', 'Mostrar Todos'); }
function updateStatusFilter(checkbox) { updateFilterArray('status', checkbox, 'status-label', 'Mostrar Todos'); }
function updateOrdenFilter(checkbox) { updateFilterArray('orden', checkbox, 'orden-label', 'Mostrar Todos'); }
function updateInicioFilter(checkbox) { updateFilterArray('inicio', checkbox, 'inicio-label', 'Mostrar Todos'); }
function updateFinFilter(checkbox) { updateFilterArray('fin', checkbox, 'fin-label', 'Mostrar Todos'); }

function updateFilterArray(key, checkbox, labelId, defaultText) {
    if (checkbox && checkbox.checked !== undefined && checkbox.checked !== null) {
        if (checkbox.checked) {
            if (!selectedFilters[key].includes(checkbox.value)) {
                selectedFilters[key].push(checkbox.value);
            }
        } else {
            selectedFilters[key] = selectedFilters[key].filter(p => p !== checkbox.value);
        }
    }
    
    const label = document.getElementById(labelId);
    if (label) {
        if (selectedFilters[key].length === 0) label.textContent = defaultText;
        else if (selectedFilters[key].length === 1) label.textContent = selectedFilters[key][0];
        else label.textContent = `${selectedFilters[key].length} seleccionados`;
    }
    applyFilters();
}

/**
 * Activa o desactiva un filtro rápido desde los banners de KPIs del Match.
 */
function setQuickFilter(type) {
    if (activeQuickFilter === type) {
        activeQuickFilter = null; // Desactivar si se hace clic de nuevo
    } else {
        activeQuickFilter = type;
    }
    
    // Resaltar visualmente el botón activo
    const cards = document.querySelectorAll('.match-kpi-card');
    cards.forEach(c => {
        c.style.transform = 'scale(1)';
        c.style.boxShadow = 'none';
        c.style.borderColor = 'rgba(255,255,255,0.1)';
        if (c.getAttribute('data-type') === activeQuickFilter) {
            c.style.transform = 'scale(1.05)';
            c.style.boxShadow = '0 8px 24px rgba(0,0,0,0.3)';
            c.style.borderColor = '#fff';
        }
    });

    applyFilters();
}

function applyFilters() {
    const searchTerm = (document.getElementById('text-search-input')?.value || "").toLowerCase().trim();
    
    // Normalización de filtros seleccionados para búsqueda rápida en el bucle
    const selNormalized = {};
    Object.keys(selectedFilters).forEach(key => {
        selNormalized[key] = selectedFilters[key].map(v => String(v).toUpperCase());
    });

    const filtered = globalData.filter(item => isItemMatch(item, selNormalized, searchTerm));

    updateMetrics(filtered);
    renderTable(filtered);
    updateCharts(filtered); // Cross-Filtering: Charts update each other

    // FILTROS DINAMICOS (Cascada Cruzada): Actualizar dropdowns solo en módulo Costos
    if (currentView === 'costos') {
        // Cálculo de Pareto antes de filtrar por Pareto mismo (basado en filtros descriptivos)
        calculateParetoSet(globalData.filter(item => {
            const tempFilters = {...selNormalized, pareto: []}; // Ignorar pareto para el cálculo del set
            return isItemMatch(item, tempFilters, searchTerm, true); // true = skipAnalytical
        }));
        
        populateFilterOptions(true, selNormalized, searchTerm);
    }

    lastFilteredData = filtered;

    // Mostrar/ocultar boton de copiar ordenes (si hay ordenes en el dataset actual)
    const copyBtn = document.getElementById('copy-orders-btn-container');
    if (copyBtn) {
        let uniqueOrders = [];
        if (currentView === 'costos') {
            uniqueOrders = [...new Set(filtered.map(r => (r.SEND_ID || r['Orden'] || '').toString().replace(/[^0-9]/g, '')).filter(v => v !== ''))];
            const btnText = document.getElementById('copy-orders-btn');
            if (btnText) btnText.innerHTML = `<i class='bx bx-copy'></i> Copiar IDs Emisor (<span id="copy-orders-count">0</span>)`;
        } else {
            uniqueOrders = [...new Set(filtered.map(r => (r.AUFNR || r['ORDEN'] || '').toString().trim()).filter(v => v !== '' && v !== '0'))];
            const btnText = document.getElementById('copy-orders-btn');
            if (btnText) btnText.innerHTML = `<i class='bx bx-copy'></i> Copiar Órdenes (<span id="copy-orders-count">0</span>)`;
        }

        if (uniqueOrders.length > 0) {
            const countEl = document.getElementById('copy-orders-count');
            if (countEl) countEl.textContent = uniqueOrders.length;
            copyBtn.classList.remove('hidden');
        } else {
            copyBtn.classList.add('hidden');
        }
    }

    // Toggle para reportes especializados
    const btnBacklog = document.getElementById('btn-backlog-report');
    const btnIw38 = document.getElementById('btn-iw38-report');
    const btnIw38Matrix = document.getElementById('btn-iw38-matrix-report');
    const btnIw28Matrix = document.getElementById('btn-iw28-matrix-report');
    const btnIwbkReport = document.getElementById('btn-iwbk-report');
    const btnMb52Report = document.getElementById('btn-mb52-report');
    const btnMatchReport = document.getElementById('btn-match-report');
    
    if (btnBacklog) btnBacklog.style.display = currentView === 'avisos' ? 'flex' : 'none';
    if (btnIw38) btnIw38.style.display = currentView === 'ordenes' ? 'flex' : 'none';
    if (btnIw38Matrix) btnIw38Matrix.style.display = currentView === 'ordenes' ? 'flex' : 'none';
    if (btnIw28Matrix) btnIw28Matrix.style.display = currentView === 'avisos' ? 'flex' : 'none';
    if (btnIwbkReport) btnIwbkReport.style.display = currentView === 'iwbk' ? 'flex' : 'none';
    if (btnMb52Report) btnMb52Report.style.display = currentView === 'mb52' ? 'flex' : 'none';
    if (btnMatchReport) btnMatchReport.style.display = currentView === 'match' ? 'flex' : 'none';

    
    // Mostrar/ocultar boton de copiar materiales (solo en vista IWBK)
    const copyMatBtn = document.getElementById('copy-materials-btn-container');
    if (copyMatBtn) {
        if (currentView === 'iwbk' && filtered.length > 0) {
            const uniqueMats = [...new Set(filtered.map(r => (r.MATNR || '').trim()).filter(v => v !== ''))];
            const countMatEl = document.getElementById('copy-materials-count');
            if (countMatEl) countMatEl.textContent = uniqueMats.length;
            copyMatBtn.classList.remove('hidden');
        } else {
            copyMatBtn.classList.add('hidden');
        }
    }
}

/**
 * ══════════════════════════════════════════════════════════════════
 *  MOTOR DE CLASIFICACIÓN IWBK — Reglas de Negocio del Planeador
 * ══════════════════════════════════════════════════════════════════
 * Retorna un objeto { code, label, color, icon, priority } para cada ítem.
 *
 * Reglas (en orden de prioridad):
 *  1. EJECUTADO        : Cant.Necesaria = Cant.Tomada → material consumido OK
 *  2. ALERTA_PLANEACION: Cant.Verificada = 0 Y Necesaria ≠ Tomada
 *                        → salida final marcada sin consumo real (error planeación)
 *  3. VENCIDO          : Cant.Verificada > 0 Y Inicio Extremo < hoy → bloqueada y vencida
 *  4. PENDIENTE        : Cant.Verificada > 0 → en tiempo, aún se puede completar
 */
function getIWBKItemStatus(item) {
    const parseQ = v => parseFloat(String(v || 0).replace(/\./g, '').replace(',', '.')) || 0;
    const necesaria   = parseQ(item.BDMNG);
    const tomada      = parseQ(item.ENMNG);
    const verificada  = parseQ(item.VMENG);
    const today = new Date(); today.setHours(0,0,0,0);

    // Inicio Extremo (FSAVD) — parseo formato SAP DD.MM.YYYY
    let inicioExtremo = null;
    const fechaStr = item.FSAVD || item['Inicio Extremo'] || item['INICIO EXTREMO'] || '';
    if (fechaStr) {
        const p = String(fechaStr).split('.');
        if (p.length === 3) inicioExtremo = new Date(p[2], p[1]-1, p[0]);
    }
    const isPast = inicioExtremo && inicioExtremo < today;

    // ── Regla 1: Ejecutado (consumo completo) ────────────────────────
    if (necesaria > 0 && necesaria === tomada) {
        return { code:'executed', label:'Ejecutado', color:'#1d4ed8',
                 bg:'rgba(29,78,216,0.08)', icon:'✅', priority:4 };
    }

    // ── Regla 2: Alerta de Planeación (Verificada=0 pero no consumido) ─
    if (verificada === 0 && necesaria !== tomada) {
        return { code:'alert', label:'Alerta Planeación', color:'#dc2626',
                 bg:'rgba(220,38,38,0.08)', icon:'🔴', priority:1 };
    }

    // ── Regla 3: Vencido (pendiente + fecha extremo superada) ─────────
    if (verificada > 0 && isPast) {
        return { code:'overdue', label:'Vencido', color:'#ea580c',
                 bg:'rgba(234,88,12,0.08)', icon:'⚠️', priority:2 };
    }

    // ── Regla 4: Pendiente (en tiempo) ───────────────────────────────
    return { code:'pending', label:'Pendiente', color:'#16a34a',
             bg:'rgba(22,163,74,0.08)', icon:'🟡', priority:3 };
}

function updateMetrics(data) {
    const analyticsPanel = document.getElementById('analytics-panel');
    if (!analyticsPanel) return;

    // Sincronizar mapeo de receptores si estamos en vista de costos
    if (currentView === 'costos' && data && data.length > 0) {
        syncOrderReceptorMapping(data);
    }

    // Si no hay datos, el panel DEBE permanecer oculto
    // Adicionalmente, si es costos, verificar si hay valores reales para graficar
    let hasValues = true;
    if (currentView === 'costos' && data.length > 0) {
        const totalVal = data.reduce((acc, item) => acc + (getFinanceValues(item).exec || 0), 0);
        if (totalVal <= 0) hasValues = false;
    }

    if (!data || data.length === 0 || !hasValues) {
        analyticsPanel.classList.add('hidden');
        analyticsPanel.style.display = 'none';
        return;
    }

    analyticsPanel.classList.remove('hidden');
    analyticsPanel.style.display = 'block';

    animateValue("kpi-total", 0, data.length, 600);
    const totalLabel = document.querySelector("#view-metrics .kpi-card p");
    if (totalLabel) {
        if (currentView === 'costos') totalLabel.textContent = "Total Registros de Costo";
        else if (currentView === 'iwbk') totalLabel.textContent = "Total Materiales Mapeados";
        else if (currentView === 'mb52') totalLabel.textContent = "Líneas de Stock Únicas";
        else totalLabel.textContent = "Total Registros Analizados";
    }
    
    const sinOrdenCard = document.getElementById('kpi-sinorden')?.closest('.kpi-card');
    const criticoCard = document.getElementById('kpi-critico')?.closest('.kpi-card');

    if (currentView === 'iwbk') {
        if (sinOrdenCard) sinOrdenCard.style.display = 'flex';
        if (criticoCard) criticoCard.style.display = 'flex';
        
        const lblSinOrden = document.getElementById("kpi-sinorden").nextElementSibling;
        const lblCritico  = document.getElementById("kpi-critico").nextElementSibling;
        if (lblSinOrden) lblSinOrden.textContent = "Materiales con Faltante";
        if (lblCritico)  lblCritico.textContent  = "Órdenes con Faltantes";
        
        const iconSinOrden = document.getElementById("kpi-sinorden").parentElement.previousElementSibling;
        const iconCritico  = document.getElementById("kpi-critico").parentElement.previousElementSibling;
        if (iconSinOrden) iconSinOrden.className = 'bx bx-error';
        if (iconCritico)  iconCritico.className  = 'bx bx-task-x';

        // ── Nueva lógica de conteo basada en reglas de negocio ──
        const statuses  = data.map(item => getIWBKItemStatus(item));
        const alertas   = statuses.filter(s => s.code === 'alert').length;
        const vencidos  = statuses.filter(s => s.code === 'overdue').length;
        const pendientes= statuses.filter(s => s.code === 'pending').length;
        const faltantes = alertas + vencidos + pendientes;  // todo lo que no es ejecutado

        const ordenesConFaltante = [...new Set(
            data.filter(item => getIWBKItemStatus(item).code !== 'executed')
                .map(item => item.AUFNR || item.ORDEN)
        )].length;

        animateValue("kpi-sinorden", 0, faltantes, 600, "");
        animateValue("kpi-critico", 0, ordenesConFaltante, 600, "");

    } else if (currentView === 'mb52') {
        if (sinOrdenCard) sinOrdenCard.style.display = 'flex';
        if (criticoCard) criticoCard.style.display = 'flex';
        
        let totalVal = 0;
        let totalQty = 0;
        data.forEach(item => {
            if (item.SALK3) {
                const rawVal = String(item.SALK3).replace(/[$.]/g, '').replace(',', '.');
                totalVal += parseFloat(rawVal) || 0;
            }
            if (item.LABST) {
                const rawQty = String(item.LABST).replace(/[$.]/g, '').replace(',', '.');
                totalQty += parseFloat(rawQty) || 0;
            }
        });
        
        const lblSinOrden = document.getElementById("kpi-sinorden").nextElementSibling;
        const lblCritico = document.getElementById("kpi-critico").nextElementSibling;
        if (lblSinOrden) lblSinOrden.textContent = "Valor Total Stock";
        if (lblCritico) lblCritico.textContent = "Unidades Físicas";
        
        const iconSinOrden = document.getElementById("kpi-sinorden").parentElement.previousElementSibling;
        const iconCritico = document.getElementById("kpi-critico").parentElement.previousElementSibling;
        if (iconSinOrden) iconSinOrden.className = 'bx bx-dollar-circle';
        if (iconCritico) iconCritico.className = 'bx bx-package';

        animateValue("kpi-sinorden", 0, totalVal, 600, "$");
        animateValue("kpi-critico", 0, totalQty, 600, "");

    } else if (currentView === 'match') {
        if (sinOrdenCard) sinOrdenCard.style.display = 'flex';
        if (criticoCard) criticoCard.style.display = 'flex';
        
        const okCount = data.filter(item => item.STOCK_OK === true || item.STOCK_OK === 'true').length;
        const faltantes = data.filter(item => item.STOCK_OK === false || item.STOCK_OK === 'false').length;
        
        const lblSinOrden = document.getElementById("kpi-sinorden").nextElementSibling;
        const lblCritico = document.getElementById("kpi-critico").nextElementSibling;
        
        if (lblSinOrden) lblSinOrden.textContent = "Materiales con Stock OK";
        if (lblCritico) lblCritico.textContent = "Materiales Faltantes (IWBK)";
        
        const iconSinOrden = document.getElementById("kpi-sinorden").parentElement.previousElementSibling;
        const iconCritico = document.getElementById("kpi-critico").parentElement.previousElementSibling;
        if (iconSinOrden) iconSinOrden.className = 'bx bxs-check-shield';
        if (iconCritico) iconCritico.className = 'bx bxs-error-alt';

        animateValue("kpi-sinorden", 0, okCount, 600, "");
        animateValue("kpi-critico", 0, faltantes, 600, "");

    } else if (currentView === 'kob1') {
        if (sinOrdenCard) sinOrdenCard.style.display = 'flex';
        if (criticoCard) criticoCard.style.display = 'flex';
        
        let totalVal = 0;
        data.forEach(item => {
            const rawVal = item.WTG001 || item.WKG001 || item['Valor/Mon.soc.CO'] || item['Valor/Mon.soc.'] || 0;
            const parsedVal = parseFloat(String(rawVal).replace(/[$.]/g, '').replace(',', '.')) || 0;
            totalVal += parsedVal;
        });

        const lblSinOrden = document.getElementById("kpi-sinorden").nextElementSibling;
        const lblCritico = document.getElementById("kpi-critico").nextElementSibling;
        if (lblSinOrden) lblSinOrden.textContent = "Gasto Total KOB1";
        if (lblCritico) lblCritico.textContent = "Órdenes Analizadas";
        
        const iconSinOrden = document.getElementById("kpi-sinorden").parentElement.previousElementSibling;
        const iconCritico = document.getElementById("kpi-critico").parentElement.previousElementSibling;
        if (iconSinOrden) iconSinOrden.className = 'bx bx-dollar-circle';
        if (iconCritico) iconCritico.className = 'bx bx-wrench';

        const uniqueOrders = [...new Set(data.map(item => item.OBJ_TXT || item.AUFNR || item['Orden']))].filter(Boolean).length;

        animateValue("kpi-sinorden", 0, Math.round(totalVal), 600, "$");
        animateValue("kpi-critico", 0, uniqueOrders, 600, "");

    } else {
        if (sinOrdenCard) sinOrdenCard.style.display = 'flex';
        if (criticoCard) criticoCard.style.display = 'flex';
        
        const lblSinOrden = document.getElementById("kpi-sinorden").nextElementSibling;
        const lblCritico = document.getElementById("kpi-critico").nextElementSibling;
        if (lblSinOrden) lblSinOrden.textContent = "Sin Orden Generada";
        if (lblCritico) lblCritico.textContent = "Cuello de Botella (Proceso)";

        const iconSinOrden = document.getElementById("kpi-sinorden").parentElement.previousElementSibling;
        const iconCritico = document.getElementById("kpi-critico").parentElement.previousElementSibling;
        if (iconSinOrden) iconSinOrden.className = 'bx bx-error-circle';
        if (iconCritico) iconCritico.className = 'bx bx-trending-up';
        
        const sinOrden = data.filter(item => !item.AUFNR || item.AUFNR === "").length;
        const sinOrdenPerc = data.length > 0 ? Math.round((sinOrden / data.length) * 100) : 0;
        animateValue("kpi-sinorden", 0, sinOrdenPerc, 600, "%");

        const counts = {};
        data.forEach(item => { counts[item.PROCESO] = (counts[item.PROCESO] || 0) + 1; });
        const bottleneck = Object.entries(counts).sort((a,b) => b[1] - a[1])[0];
        document.getElementById('kpi-critico').textContent = bottleneck ? bottleneck[0] : "N/A";
    }

    const financeKPIs = document.getElementById('finance-kpis');
    if (financeKPIs) {
        // Costos: HABILITAR KPIs financieros y gráficos correspondientes
        const mainGrid = document.getElementById('analytics-grid-main');
        if (mainGrid) mainGrid.style.display = 'grid';

        if (currentView === 'costos') {
            financeKPIs.classList.remove('hidden');
            if (document.getElementById('card-main-pareto')) {
                document.getElementById('card-main-pareto').style.gridColumn = 'span 2';
            }
            // Gráficas extra para costos
            if (document.getElementById('finance-chart-container')) document.getElementById('finance-chart-container').style.display = 'block';
            if (document.getElementById('finance-time-container')) document.getElementById('finance-time-container').style.display = 'block';




            let totalBudget = 0, totalExec = 0;
            const receptorMap = {};
            data.forEach(item => {
                const fin = getFinanceValues(item);
                totalBudget += fin.budget;
                totalExec += fin.exec;
                const rec = item.REC_TXT || "S/Receptor";
                receptorMap[rec] = (receptorMap[rec] || 0) + fin.exec;
            });

            animateValue("kpi-presupuesto", 0, Math.round(totalBudget), 600, "$$");
            animateValue("kpi-ejecucion", 0, Math.round(totalExec), 600, "$$");
            
            // Etiqueta para el Top Receptor
            const topRecLabel = document.getElementById("kpi-deviacion")?.nextElementSibling;
            if (topRecLabel) topRecLabel.textContent = "Receptor Mayor Gasto";
            const topRec = Object.entries(receptorMap).sort((a,b) => b[1] - a[1])[0];
            if (document.getElementById('kpi-deviacion')) {
                document.getElementById('kpi-deviacion').textContent = topRec ? (topRec[0].substring(0, 15) + "...") : "N/A";
            }

        } else if (currentView === 'kob1') {
            financeKPIs.classList.add('hidden');
            // Ocultar TODAS las gráficas de forma agresiva
            const chartsGrid = document.getElementById('analytics-grid-main');
            if (chartsGrid) {
                chartsGrid.style.setProperty('display', 'none', 'important');
                chartsGrid.classList.add('hidden');
            }
            const financeGrid = document.getElementById('finance-charts-grid');
            if (financeGrid) {
                financeGrid.style.setProperty('display', 'none', 'important');
                financeGrid.classList.add('hidden');
            }
            if (document.getElementById('finance-chart-container')) document.getElementById('finance-chart-container').style.display = 'none';
            if (document.getElementById('finance-time-container')) document.getElementById('finance-time-container').style.display = 'none';
            
            // Inicializar el motor de tablas dinámicas
            initKob1Pivot(data);
        } else {
            const hasFinanceData = data.some(item => (item.COST_REAL || item.GKSTI || item['Val/MonS-C'] || item.WKG_0) !== undefined);

            const showFinance = hasFinanceData && (currentView === 'costos' || currentView === 'ordenes');

            if (showFinance) {
                financeKPIs.classList.remove('hidden');
                if (document.getElementById('card-main-pareto')) {
                    // Solo en 'costos' usamos el span 2 para el Pareto. En IW38 mantenemos el diseño original.
                    document.getElementById('card-main-pareto').style.gridColumn = (currentView === 'costos') ? 'span 2' : '1';
                }
                document.getElementById('finance-chart-container')?.style.setProperty('display', 'block');
                document.getElementById('finance-time-container')?.style.setProperty('display', 'block');
            } else {
                financeKPIs.classList.add('hidden');
                if (document.getElementById('card-main-pareto')) {
                    document.getElementById('card-main-pareto').style.gridColumn = '1';
                }
                document.getElementById('finance-chart-container')?.style.setProperty('display', 'none');
                document.getElementById('finance-time-container')?.style.setProperty('display', 'none');
            }

            if (showFinance) {
                let totalBudget = 0, totalExec = 0;
                data.forEach(item => {
                    const fin = getFinanceValues(item);
                    totalBudget += fin.budget;
                    totalExec += fin.exec;
                });

                animateValue("kpi-presupuesto", 0, Math.round(totalBudget), 600, "$$");
                animateValue("kpi-ejecucion", 0, Math.round(totalExec), 600, "$$");

                const dev = totalBudget > 0 ? Math.round(((totalExec - totalBudget) / totalBudget) * 100) : 0;
                animateValue("kpi-deviacion", 0, dev, 600, "%");
                
                const devLabel = document.getElementById("kpi-deviacion")?.nextElementSibling;
                if (devLabel) devLabel.textContent = "Desviación Presupuesto";
            } else {
                financeKPIs.classList.add('hidden');
                // Ocultar gráficas extra
                if (document.getElementById('finance-chart-container')) document.getElementById('finance-chart-container').style.display = 'none';
                if (document.getElementById('finance-time-container')) document.getElementById('finance-time-container').style.display = 'none';
            }
        }
    }

    updateCharts(data);
}



function isItemMatch(item, filters, searchTerm) {
    let matchProceso = true, matchGrupo = true, matchAutor = true, 
        matchClase = true, matchOrden = true, matchStatus = true,
        matchInicio = true, matchFin = true,
        matchText = true;

    if (currentView === 'costos') {
        const itemReceptor = (item['REC_TXT'] || "").toUpperCase();
        const itemIDReceptor = (item['REC_ID'] || "").toUpperCase();
        const itemIDEmisor = (item['SEND_ID'] || "").toUpperCase();
        const itemDetalleEmisor = (item['SEND_TXT'] || "").toUpperCase();
        const itemMoneda = (item['WAERS'] || "").toUpperCase();

        matchProceso = filters.proceso.length === 0 || filters.proceso.includes(String(item.PROCESO).toUpperCase());
        matchGrupo = filters.grupo.length === 0 || filters.grupo.includes(itemReceptor);
        matchAutor = filters.autor.length === 0 || filters.autor.includes(itemIDReceptor);
        matchClase = filters.clase.length === 0 || filters.clase.includes(itemIDEmisor);
        matchStatus = filters.status.length === 0 || filters.status.includes(itemDetalleEmisor);
        matchOrden = filters.orden.length === 0 || filters.orden.includes(itemMoneda);

        // --- FILTROS DE INTELIGENCIA ANALITICA (SOLO COSTOS) ---
        if (!arguments[3]) { // Si no estamos en skipAnalytical
            // 1. Filtro Pareto
            if (analyticalFilters.paretoActive && !analyticalFilters.paretoSet.has(item)) {
                return false;
            }

            // 2. Filtro Salud Presupuestal
            if (analyticalFilters.healthStatus !== 'all') {
                const fin = getFinanceValues(item);
                const dev = fin.budget > 0 ? (fin.exec / fin.budget) : 1.1; // Fallback 1.1 if no budget
                
                if (analyticalFilters.healthStatus === 'good' && dev > 0.9) return false;
                if (analyticalFilters.healthStatus === 'warn' && (dev <= 0.9 || dev > 1.1)) return false;
                if (analyticalFilters.healthStatus === 'crit' && dev <= 1.1) return false;
            }

            // 3. Filtro Magnitud
            const magnitude = document.getElementById('magnitude-filter')?.value || 'all';
            if (magnitude !== 'all') {
                const exec = getFinanceValues(item).exec;
                if (magnitude === 'high' && exec < 10000000) return false;
                if (magnitude === 'mid' && (exec < 1000000 || exec >= 10000000)) return false;
                if (magnitude === 'low' && exec >= 1000000) return false;
            }
        }

    } else if (currentView === 'iwbk') {
        const itemProceso = String(item['PROCESO'] || "").toUpperCase();
        const itemGrupo   = String(item['INGRP']   || "").toUpperCase();
        const itemOrden   = String(item['AUFNR'] || item['ORDEN'] || "").toUpperCase();
        // Fechas extremas: agrupar por Mes-Año para coincidir con las opciones del dropdown
        const itemInicio  = getMonthYearGrouping(item['FSAVD'] || item['Inicio Extremo'] || item['INICIO EXTREMO'] || "");
        const itemFin     = getMonthYearGrouping(item['SSAVD'] || item['Fin Extremo']    || item['FIN EXTREMO']    || "");

        // Mapeado de filtros IWBK (enriquecidos con IW38):
        // proceso -> Proceso (PROCESO, derivado de TPLNR via IW38)
        // grupo   -> Grupo de Planificación (INGRP, de IW38)
        // clase   -> Orden de Trabajo (AUFNR)
        // inicio  -> Inicio Extremo (FSAVD) agrupado por Mes
        // fin     -> Fin Extremo (SSAVD) agrupado por Mes
        matchProceso = filters.proceso.length === 0 || filters.proceso.includes(itemProceso);
        matchGrupo   = filters.grupo.length   === 0 || filters.grupo.includes(itemGrupo);
        matchClase   = filters.clase.length   === 0 || filters.clase.includes(itemOrden);
        matchInicio  = filters.inicio.length  === 0 || filters.inicio.some(f => f.toUpperCase() === (itemInicio || "").toUpperCase());
        matchFin     = filters.fin.length     === 0 || filters.fin.some(f   => f.toUpperCase() === (itemFin    || "").toUpperCase());

        matchAutor  = true; // No aplica en IWBK
        matchStatus = true; // No aplica en IWBK
        matchOrden  = true; // Usa matchClase

    } else if (currentView === 'mb52') {
        const itemCentro = String(item['WERKS'] || "").toUpperCase();
        const itemAlmacen = String(item['LGORT'] || "").toUpperCase();
        const itemMat = String(item['MATNR'] || "").toUpperCase();
        const itemMaktx = String(item['MAKTX'] || "").toUpperCase();
        const itemLote = String(item['CHARG'] || "").toUpperCase();
        const itemTipo = String(item['MTART'] || "").toUpperCase();
        const itemUM = String(item['MEINS'] || "").toUpperCase();

        matchProceso = filters.proceso.length === 0 || filters.proceso.includes(itemMaktx);
        matchGrupo = filters.grupo.length === 0 || filters.grupo.includes(itemAlmacen);
        // El filtro de Código Material en la UI de MB52 usa la clave 'clase'
        matchClase = filters.clase.length === 0 || filters.clase.includes(itemMat);
        
        matchStatus = true; 
        matchAutor = true; 
        matchOrden = true; 

        if (searchTerm) {
            matchText = itemMat.toLowerCase().includes(searchTerm) || 
                        itemMaktx.toLowerCase().includes(searchTerm);
        }
    } else if (currentView === 'kob1') {
        const itemOrden = String(item['OBJ_TXT'] || item['AUFNR'] || item['Orden'] || "").toUpperCase();
        const itemClaseCoste = String(item['CEL_KTXT'] || item['KSTAR'] || "").toUpperCase();

        matchProceso = filters.proceso.length === 0 || filters.proceso.includes(itemOrden);
        matchGrupo = filters.grupo.length === 0 || filters.grupo.includes(itemClaseCoste);
        matchAutor = true;
        matchClase = true;
        matchOrden = true;
        matchStatus = true;

        if (searchTerm) {
            matchText = itemOrden.toLowerCase().includes(searchTerm) || 
                        itemClaseCoste.toLowerCase().includes(searchTerm) ||
                        String(item.SGTXT || item['Texto'] || "").toLowerCase().includes(searchTerm);
        }
    } else if (currentView === 'match') {
        const itemMat = String(item.MAKTX || item.MATNR || "").toUpperCase();
        const itemAlmacen = String(item.LGORT_MB52 || "").toUpperCase();
        const itemOper = String(item.LTXA1 || "").toUpperCase();
        const itemStatus = String(item.STTXT || "").toUpperCase();

        matchProceso = filters.proceso.length === 0 || filters.proceso.includes(itemMat);
        matchGrupo = filters.grupo.length === 0 || filters.grupo.includes(itemAlmacen);
        matchAutor = filters.autor.length === 0 || filters.autor.includes(itemOper);
        matchOrden = filters.orden.length === 0 || filters.orden.includes(itemStatus);
        
        matchClase = true;
        matchStatus = true;

        // Filtros rápidos de KPIs
        if (activeQuickFilter) {
            if (activeQuickFilter === 'matched') {
                if (item._MATCH_STATUS !== 'ENCONTRADO') return false;
            } else if (activeQuickFilter === 'unmatched') {
                if (item._MATCH_STATUS !== 'NO_ENCONTRADO_MB52') return false;
            } else if (activeQuickFilter === 'stock_ok') {
                if (item.STOCK_OK !== true) return false;
            } else if (activeQuickFilter === 'stock_nok') {
                if (item.STOCK_OK !== false) return false;
            }
        }

        if (searchTerm) {
            matchText = itemMat.toLowerCase().includes(searchTerm) || 
                        String(item.MATNR || "").toLowerCase().includes(searchTerm) ||
                        itemOper.toLowerCase().includes(searchTerm);
        }
    } else {
        const itemAutor = String(item.QMNAM || item.ERNAM || "").toUpperCase();
        const itemProceso = String(item.PROCESO || "").toUpperCase();
        const itemGrupo = String(item.INGRP || "").toUpperCase();
        const itemClase = String(item.AUART || "").toUpperCase();

        matchProceso = filters.proceso.length === 0 || filters.proceso.includes(itemProceso);
        matchGrupo = filters.grupo.length === 0 || filters.grupo.includes(itemGrupo);
        matchAutor = filters.autor.length === 0 || filters.autor.includes(itemAutor);
        matchClase = filters.clase.length === 0 || filters.clase.includes(itemClase);
        
        if (filters.orden.length > 0) {
            const hasOrden = item.AUFNR && item.AUFNR !== "";
            const isSinOrdenFilter = filters.orden.includes("SIN_ORDEN");
            const techStatusFilters = filters.orden.filter(f => f !== "SIN_ORDEN");
            const matchesSinOrden = isSinOrdenFilter && !hasOrden;
            const sysStatus = (item.STTXT || "").toUpperCase();
            const matchesTechStatus = techStatusFilters.some(s => sysStatus.includes(s.toUpperCase()));
            matchOrden = matchesSinOrden || matchesTechStatus;
        }
        if (filters.status.length > 0) {
            if (currentView === 'avisos') {
                const itemGroup = getMonthYearGrouping(item.QMDAT).toUpperCase();
                matchStatus = filters.status.includes(itemGroup);
            } else {
                const usrStatus = (item.USTXT || "").toUpperCase();
                matchStatus = filters.status.some(s => usrStatus.includes(s.toUpperCase()));
            }
        }
        if (filters.inicio && filters.inicio.length > 0) {
            const itemGroup = getMonthYearGrouping(item.GSTRP).toUpperCase();
            if (!filters.inicio.includes(itemGroup)) return false;
        }
        if (filters.fin && filters.fin.length > 0) {
            const itemGroup = getMonthYearGrouping(item.GLTRP).toUpperCase();
            if (!filters.fin.includes(itemGroup)) return false;
        }
    }

    if (searchTerm) {
        if (currentView === 'costos') {
            matchText = (item.SEND_TXT || "").toLowerCase().includes(searchTerm);
        } else if (currentView === 'iwbk') {
            const text = (item.MATXT || item.MAKTX || item.MATNR || "").toLowerCase();
            matchText = text.includes(searchTerm);
        } else if (currentView === 'mb52') {
            // Ya manejado arriba para mayor precisión
        } else {
            const text = (item.QMTXT || item.KTEXT || item.AUFNR || item.QMNUM || "").toLowerCase();
            matchText = text.includes(searchTerm);
        }
    }

    return matchProceso && matchGrupo && matchAutor && matchClase && matchOrden && matchStatus && matchInicio && matchFin && matchText;
}

function updateCharts(data) {
    if (currentView === 'kob1') return;

    const ctxBarElement = document.getElementById('barChart');
    const ctxDoughnutElement = document.getElementById('doughnutChart');
    const ctxFinanceElement = document.getElementById('financeChart');
    const ctxFinanceTimeElement = document.getElementById('financeTimeChart');
    if (!ctxBarElement || !ctxDoughnutElement) return;

    const ctxBar = ctxBarElement.getContext('2d');
    const ctxDoughnut = ctxDoughnutElement.getContext('2d');

    // 1. Chart 1: Dinámico según la Vista
    let labels = [], totals = [], criticals = [], chartTitle = "Salud de Planificación por Proceso";
    let chartTitleDoughnut = "Distribución por Almacén / Centro";
    let datasetLabels = ['Total Avisos', 'Pendientes/Críticos'];
    
    if (currentView === 'iwbk') {
        chartTitle = "Top 10 Materiales Críticos (Por Cantidad Faltante)";
        datasetLabels = ['Cantidad Faltante'];
        
        const matShortageMap = {};
        data.forEach(item => {
            const req = parseFloat(String(item.BDMNG || 0).replace(/\./g, '').replace(',', '.')) || 0;
            const ver = parseFloat(String(item.VMENG || 0).replace(/\./g, '').replace(',', '.')) || 0;
            const delta = Math.max(0, req - ver);
            
            if (delta > 0) {
                // Excluir filas sin material (totales SAP) — deben tener MATNR o MAKTX/MATXT
                const matCode = (item.MATNR || '').trim();
                const matName = (item.MATXT || item.MAKTX || '').trim();
                if (!matCode && !matName) return; // skip total rows
                const label = matName || matCode;
                matShortageMap[label] = (matShortageMap[label] || 0) + delta;
            }
        });

        const sortedMats = Object.entries(matShortageMap)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 10);

        labels = sortedMats.map(m => m[0].length > 25 ? m[0].substring(0, 25) + "..." : m[0]);
        const fullLabels = sortedMats.map(m => m[0]);
        totals = sortedMats.map(m => m[1]);
        criticals = sortedMats.map(m => 0); 

        // Guardar para uso en onClick
        ctxBar.canvas.fullLabels = fullLabels;
    } else if (currentView === 'mb52' || currentView === 'match') {
        chartTitle = "Top 10 Materiales por Valor de Inventario";
        datasetLabels = ['Valor Total (COP)'];
        
        const matValueMap = {};
        // Detectar columna de valor según el origen de los datos
        let valueKey = 'SALK3';
        if (currentView === 'match') {
            valueKey = 'SALK3_MB52';
        } else {
            // En MB52 pura, probar 'VALOR' (V17) o 'SALK3' (SAP standard)
            const firstWithVal = data.find(item => item.VALOR !== undefined || item.SALK3 !== undefined);
            if (firstWithVal) {
                valueKey = firstWithVal.VALOR !== undefined ? 'VALOR' : 'SALK3';
            }
        }

        data.forEach(item => {
            const val = parseFloat(String(item[valueKey] || 0).replace(/\./g, '').replace(',', '.')) || 0;
            const name = (item.MAKTX || item.MATXT || item.MATNR || "Desconocido").trim();
            matValueMap[name] = (matValueMap[name] || 0) + val;
        });

        const sorted = Object.entries(matValueMap)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 10);

        labels = sorted.map(m => m[0].length > 25 ? m[0].substring(0, 25) + "..." : m[0]);
        const fullLabels = sorted.map(m => m[0]);
        totals = sorted.map(m => m[1]);
        criticals = sorted.map(m => 0);
        
        ctxBar.canvas.fullLabels = fullLabels;
    } else if (currentView === 'costos') {
        chartTitle = "Top 10 Órdenes con Mayor Gasto (Pareto)";
        datasetLabels = ['Gasto Real (COP)'];
        
        const orderMap = {};
        data.forEach(item => {
            const order = (item.SEND_TXT || item['Txt.breve emisor'] || item.SEND_ID || item['Orden'] || "Sin Orden").trim();
            const val = getFinanceValues(item).exec;
            orderMap[order] = (orderMap[order] || 0) + val;
        });

        const sorted = Object.entries(orderMap)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 10);

        labels = sorted.map(m => m[0].length > 25 ? m[0].substring(0, 25) + "..." : m[0]);
        const fullLabels = sorted.map(m => m[0]);
        totals = sorted.map(m => m[1]);
        criticals = sorted.map(m => 0);
        
        ctxBar.canvas.fullLabels = fullLabels;
    } else {
        const procMap = {};
        data.forEach(item => {
            if (!procMap[item.PROCESO]) procMap[item.PROCESO] = { total: 0, critical: 0 };
            procMap[item.PROCESO].total++;
            const status = (item.STTXT || item.STAT || "").toUpperCase();
            if (status.includes("CRIT") || !item.AUFNR) procMap[item.PROCESO].critical++;
        });

        labels = Object.keys(procMap);
        totals = labels.map(l => procMap[l].total);
        criticals = labels.map(l => procMap[l].critical);
    }
    
    // Titulos para los datalabels seguiran siendo blancos si tienen fondo oscuro, o oscuros si no
    const labelColor = '#1e293b';

    // Gradientes de Marca Elite (Manual Tequendama)
    const brandRedGradient = ctxBar.createLinearGradient(0, 0, 0, 400);
    brandRedGradient.addColorStop(0, '#ef3340');
    brandRedGradient.addColorStop(1, 'rgba(239, 51, 64, 0.15)');

    const eliteGreyGradient = ctxBar.createLinearGradient(0, 0, 0, 400);
    eliteGreyGradient.addColorStop(0, '#5B5B5B');
    eliteGreyGradient.addColorStop(1, 'rgba(91, 91, 91, 0.15)');

    // Actualizar Títulos de Gráficos en el DOM
    const titleBar = document.getElementById('title-bar-chart');
    if (titleBar) titleBar.textContent = chartTitle;

    const titleDonut = document.getElementById('title-donut-chart');
    if (titleDonut) {
        if (currentView === 'mb52') chartTitleDoughnut = "Valorización por Almacén";
        else if (currentView === 'costos') chartTitleDoughnut = "Distribución de Gasto por Receptor";
        else if (currentView === 'avisos' || currentView === 'ordenes') chartTitleDoughnut = "Demanda por Especialidad";
        
        titleDonut.textContent = chartTitleDoughnut;
    }

    if (charts.bar) charts.bar.destroy();
    
    // Configuración Premium para Pareto Horizontal (Mejor para etiquetas largas en todas las vistas)
    const isHorizontal = true;
    
    charts.bar = new Chart(ctxBar, {
        type: 'bar',
        data: {
            labels: labels,
            datasets: [
                { label: datasetLabels[0], data: totals, backgroundColor: brandRedGradient, borderRadius: 5 },
                { label: datasetLabels[1], data: criticals, backgroundColor: (currentView === 'avisos' || currentView === 'ordenes') ? '#d1d5db' : 'rgba(255, 255, 255, 0.12)', borderColor: 'rgba(0, 0, 0, 0.1)', borderWidth: 1, borderRadius: 5 }
            ]
        },
        options: { 
            indexAxis: isHorizontal ? 'y' : 'x',
            responsive: true, 
            maintainAspectRatio: false, 
            layout: { padding: { right: 60, left: isHorizontal ? 40 : 10, top: 10, bottom: 10 } },


            plugins: { 
                legend: { 
                    display: !isHorizontal, // Ocultar leyenda en Pareto horizontal para ganar espacio
                    labels: { color: '#0f172a', font: { weight: 'bold', size: 11 } } 
                },
                tooltip: { 
                    backgroundColor: 'rgba(15, 23, 42, 0.9)',
                    padding: 12,
                    callbacks: { 
                        label: (ctx) => {
                            const val = ctx.raw;
                            const prefix = (currentView === 'costos' || currentView === 'mb52') ? 'Valor Total' : ctx.dataset.label;
                            const formatted = (currentView === 'costos' || currentView === 'mb52') ? formatCurrencyExpert(val) : val;
                            return `${prefix}: ${formatted}`;
                        }
                    } 
                },
                datalabels: {
                    color: '#1e293b',
                    anchor: 'end',
                    align: isHorizontal ? 'right' : 'top',
                    offset: 5,
                    font: { weight: '800', size: 12, family: 'Montserrat' },
                    formatter: (val) => {
                        if (val <= 0) return '';
                        return (currentView === 'costos' || currentView === 'mb52' || currentView === 'match') ? formatCurrencyExpert(val) : val;
                    }
                }
            },
            scales: {
                x: { 
                    display: !isHorizontal, 
                    grid: { display: false },
                    ticks: { color: '#64748b', font: { size: 10 } }
                },
                y: { 
                    grid: { display: false },
                    ticks: { 
                        color: '#1e293b', 
                        font: { size: 11, weight: '700', family: 'Montserrat' },
                        autoSkip: false
                    }
                }
            },
            onClick: (e, el) => {
                if (el.length > 0) {
                    const index = el[0].index;
                    const label = charts.bar.data.labels[index];
                    const fullLabel = ctxBar.canvas.fullLabels ? ctxBar.canvas.fullLabels[index] : label;
                    
                    if (currentView === 'mb52') {
                        handleChartClick('proceso', fullLabel, 'proceso-dropdown');
                    } else if (currentView === 'costos') {
                        handleChartClick('status', fullLabel, 'status-dropdown');
                    } else {
                        handleChartClick('proceso', fullLabel, 'proceso-dropdown');
                    }
                }
            }
        }
    });


    // 2. Gráfico 2: Dinámico por vista
    const groupMap = {};
    if (currentView === 'iwbk') {
        chartTitleDoughnut = "Salud de Disponibilidad (Semáforo)";
        const dispMap = {
            'Alerta Planeación': 0,
            'Vencido':           0,
            'Pendiente':         0,
            'Ejecutado':         0
        };
        data.forEach(item => {
            const s = getIWBKItemStatus(item);
            dispMap[s.label] = (dispMap[s.label] || 0) + 1;
        });
        // Sólo mostrar categorías con al menos 1 ítem
        Object.keys(dispMap).forEach(k => { if (dispMap[k] > 0) groupMap[k] = dispMap[k]; });
    } else if (currentView === 'mb52' || currentView === 'match') {
        data.forEach(item => { 
            const name = (currentView === 'match' ? item.LGORT_MB52 : item.LGORT) || "S/Almacén";
            groupMap[name] = (groupMap[name] || 0) + 1; 
        });
    } else if (currentView === 'costos') {
        chartTitleDoughnut = "Distribución de Gasto por Receptor";
        data.forEach(item => {
            const name = (item.REC_TXT || item['Receptor'] || item.REC_ID || "Sin Receptor").trim();
            const val = getFinanceValues(item).exec;
            groupMap[name] = (groupMap[name] || 0) + val;
        });
    } else {
        data.forEach(item => { 
            const name = getGrupoNombre(item.INGRP);
            groupMap[name] = (groupMap[name] || 0) + 1; 
        });
    }

    // --- OPTIMIZACION DE LEYENDA: Agrupar en 'Otros' si hay demasiados items ---
    let finalGroupLabels = Object.keys(groupMap);
    let finalGroupData = Object.values(groupMap);

    if (finalGroupLabels.length > 8) {
        const sortedEntries = Object.entries(groupMap).sort((a, b) => b[1] - a[1]);
        const top8 = sortedEntries.slice(0, 8);
        const others = sortedEntries.slice(8);
        const othersTotal = others.reduce((sum, entry) => sum + entry[1], 0);
        
        finalGroupLabels = top8.map(e => e[0]);
        finalGroupData = top8.map(e => e[1]);
        
        if (othersTotal > 0) {
            const othersLabel = (currentView === 'avisos' || currentView === 'ordenes') ? "Otros Grupos" : "Otros Receptores";
            finalGroupLabels.push(othersLabel);
            finalGroupData.push(othersTotal);
        }
    }

    // Guardar etiquetas completas para el onClick (evitar errores por truncado "...")
    ctxDoughnut.canvas.fullLabels = [...finalGroupLabels];


    if (charts.doughnut) charts.doughnut.destroy();
    
    // Plugin personalizado para texto en el centro (Total)
    const centerText = {
        id: 'centerText',
        afterDraw(chart) {
            const { ctx, chartArea: { left, top, width, height } } = chart;
            ctx.save();
            ctx.font = 'bold 24px Montserrat';
            ctx.fillStyle = '#1e293b'; // Texto Oscuro para el centro
            ctx.textAlign = 'center';
            const total = chart.data.datasets[0].data.reduce((a, b) => a + b, 0);
            const displayTotal = currentView === 'costos' ? formatCurrencyExpert(total) : total;
            ctx.fillText(displayTotal, left + width / 2, top + height / 2 - 5);
            ctx.font = '700 11px Montserrat';
            ctx.fillStyle = '#64748b'; // Gris medio para mejor contraste contra blanco
            const subTitle = currentView === 'costos' ? 'Gasto Total' : (currentView === 'iwbk' ? 'TOTAL ITEMS' : 'TOTAL REGISTROS');
            ctx.fillText(subTitle, left + width / 2, top + height / 2 + 15);
            ctx.restore();
        }
    };

    charts.doughnut = new Chart(ctxDoughnut, {
        type: 'doughnut',
        plugins: [centerText],
        data: {
            labels: finalGroupLabels.map(l => l.length > 18 ? l.substring(0, 18) + "..." : l),
            datasets: [{
                data: finalGroupData,
                backgroundColor: currentView === 'iwbk'
                    // Orden fijo: Alerta Planeación, Vencido, Pendiente, Ejecutado
                    ? ['#dc2626', '#ea580c', '#16a34a', '#1d4ed8']
                    : ['#ef3340', '#5B5B5B', '#D7C8B2', '#91011a', '#8b5cf6', '#10b981', '#fbeedb', '#06b6d4'],
                borderWidth: 0,
                borderRadius: 8,
                spacing: 5,
                cutout: '75%',
                hoverOffset: 12
            }]
        },
        options: { 
            responsive: true, 
            maintainAspectRatio: false, 
            plugins: { 
                legend: { 
                    position: 'bottom', // Mover a la parte inferior para ganar ancho
                    labels: { 
                        color: '#475569', 
                        font: { family: 'Montserrat', size: 10, weight: '600' }, 
                        padding: 10,
                        usePointStyle: true,
                        pointStyle: 'circle'
                    } 
                },
                tooltip: { 
                    backgroundColor: 'rgba(15, 23, 42, 0.95)',
                    padding: 12,
                    callbacks: { 
                        label: (ctx) => {
                            const val = ctx.raw;
                            const formatted = currentView === 'costos' ? formatCurrencyExpert(val) : val;
                            return ` ${ctx.label}: ${formatted}`;
                        } 
                    } 
                },
                datalabels: {
                    color: '#fff',
                    font: { weight: '800', size: 12, family: 'Montserrat' }, // Fuente más grande y pesada
                    formatter: (val, ctx) => {
                        const total = ctx.dataset.data.reduce((a, b) => a + b, 0);
                        const perc = Math.round((val / total) * 100);
                        return perc > 5 ? `${perc}%` : ''; // Mostrar desde 5%
                    },
                    display: true,
                    align: 'center'
                }
            },

            onClick: (e, el) => {
                if (el.length > 0) {
                    const index = el[0].index;
                    const label = charts.doughnut.data.labels[index];
                    const fullLabel = ctxDoughnut.canvas.fullLabels ? ctxDoughnut.canvas.fullLabels[index] : label;
                    
                    const key = currentView === 'iwbk' ? 'status' : 'grupo';
                    const dropdown = currentView === 'iwbk' ? 'status-dropdown' : 'grupo-dropdown';
                    handleChartClick(key, fullLabel, dropdown);
                }
            }
        }
    });


    // 3. Gráficos Financieros (Correlación Presupuesto vs Ejecución)
    if (ctxFinanceElement && ctxFinanceTimeElement) {
        const budgetByProc = {}, execByProc = {};
        const budgetByMonth = {}, execByMonth = {};
        const months = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"];
        months.forEach(m => { budgetByMonth[m] = 0; execByMonth[m] = 0; });
        
        data.forEach(item => {
            const fin = getFinanceValues(item);
            const budget = fin.budget;
            const exec = fin.exec;
            
            const procKey = (currentView === 'costos') ? (item.REC_TXT || "Sin Proceso") : (item.PROCESO || "Sin Proceso");
            budgetByProc[procKey] = (budgetByProc[procKey] || 0) + budget;
            execByProc[procKey] = (execByProc[procKey] || 0) + exec;
            
            // Usar siempre "Fin Programado" (GLTRP) para el cronograma, tal como pidió el usuario.
            const monthName = getMes(item.GLTRP || item.FTRE || item.QMDAT); 
            if (monthName && budgetByMonth[monthName] !== undefined) {
                budgetByMonth[monthName] += budget;
                execByMonth[monthName] += exec;
            }
        });

        let labelsProc = Object.keys(execByProc)
            .sort((a, b) => execByProc[b] - execByProc[a])
            .slice(0, 12);
        
        const budgetVals = labelsProc.map(l => budgetByProc[l] || 0);
        const execVals = labelsProc.map(l => execByProc[l] || 0);

        // Distribución por Proceso (Barras Agrupadas)
        const finCtx = ctxFinanceElement.getContext('2d');
        
        // Colores Expertos (Esmeralda/Oro)
        const datasets = [
            { 
                label: 'Gasto Real (COP)', 
                data: execVals, 
                backgroundColor: brandRedGradient, 
                borderRadius: 5 
            }
        ];

        // Títulos Dinámicos Expertos
        const title1 = document.getElementById('title-finance-1');
        const title2 = document.getElementById('title-finance-2');

        if (currentView === 'costos') {
            if (title1) title1.textContent = "Análisis de Gasto Real por Proceso";
            if (title2) title2.textContent = "Top 10 Receptores (Pareto de Gasto)";
        } else {
            if (title1) title1.textContent = "Distribución Presupuestal por Proceso";
            if (title2) title2.textContent = "Cronograma de Inversión Mensual";
            const hasBudget = Object.values(budgetByProc).some(v => v > 0);
            if (hasBudget) {
                datasets.unshift({ 
                    label: 'Presupuesto Planeado', 
                    data: budgetVals, 
                    backgroundColor: 'rgba(71, 85, 105, 0.25)', 
                    borderColor: 'rgba(71, 85, 105, 0.45)', 
                    borderWidth: 1, 
                    borderRadius: 5
                });
            }
        }

        if (charts.finance) charts.finance.destroy();
        charts.finance = new Chart(finCtx, {
            type: 'bar',
            data: {
                labels: labelsProc,
                datasets: datasets
            },
            options: { 
                indexAxis: 'y',
                responsive: true, 
                maintainAspectRatio: false, 
                barPercentage: 0.8,
                categoryPercentage: 0.9,
                layout: { padding: { right: 80, left: 10, top: 10, bottom: 10 } },

                plugins: { 
                    legend: { 
                        display: true,
                        position: 'top',
                        align: 'end',
                        labels: { 
                            color: '#1e293b',
                            boxWidth: 12, 
                            font: { size: 11, weight: '600' } 
                        }
                    },
                    tooltip: { 
                        backgroundColor: 'rgba(15, 23, 42, 0.9)',
                        padding: 12,
                        callbacks: { 
                            label: (ctx) => `${ctx.dataset.label}: ${formatNumber(ctx.raw, true)}`
                        } 
                    },
                    datalabels: {
                        color: '#1e293b', 
                        anchor: 'end', 
                        align: 'right', 
                        offset: 5,
                        font: { weight: '800', size: 11, family: 'Montserrat' },
                        formatter: (val) => val > 0 ? formatCurrencyExpert(val) : ''
                    }
                },

                scales: {
                    x: { display: false },
                    y: { 
                        grid: { display: false },
                        ticks: { color: '#1e293b', font: { size: 10, weight: '700' } }
                    }
                }
            }
        });


        // 4. EXPERT VIEW: Pareto de Receptores (sustituye cronograma)
        if (currentView === 'costos') {
            const recMap = {};
            data.forEach(item => {
                const name = item.REC_TXT || "Desconocido";
                const val = getFinanceValues(item).exec;
                recMap[name] = (recMap[name] || 0) + val;
            });
            const top10Recs = Object.entries(recMap).sort((a,b) => b[1] - a[1]).slice(0, 10);
            
            if (charts.financeTime) charts.financeTime.destroy();
            charts.financeTime = new Chart(ctxFinanceTimeElement.getContext('2d'), {
                type: 'bar',
                data: {
                    labels: top10Recs.map(r => r[0].length > 20 ? r[0].substring(0, 20) + "..." : r[0]),
                    datasets: [{
                        label: 'Gasto Total (COP)',
                        data: top10Recs.map(r => r[1]),
                        backgroundColor: brandRedGradient,
                        borderRadius: 5
                    }]
                },
                options: {
                    indexAxis: 'y', // Pareto Horizontal
                    responsive: true, maintainAspectRatio: false,
                    plugins: { 
                        legend: { display: false },
                        tooltip: { callbacks: { label: (ctx) => formatNumber(ctx.raw, true) } },
                        datalabels: { 
                            color: '#1e293b', 
                            font: { size: 9, weight: 'bold' }, 
                            anchor: 'end', 
                            align: 'right', 
                            offset: 4,
                            formatter: (val) => formatCurrencyExpert(val) 
                        }
                    },
                    scales: {
                        x: { display: false },
                        y: { 
                            ticks: { 
                                color: '#1e293b', 
                                font: { size: 10, weight: 'bold', family: 'Montserrat' } 
                            },
                            grid: { display: false }
                        }
                    }
                }
            });
        } else {
            // Cronograma Mensual Original (solo para órdeness con presupuesto)
            if (charts.financeTime) charts.financeTime.destroy();
            charts.financeTime = new Chart(ctxFinanceTimeElement.getContext('2d'), {
                type: 'line',
                data: {
                    labels: months,
                    datasets: [
                        { 
                            label: 'Presupuesto', data: months.map(m => budgetByMonth[m]), 
                            borderColor: '#f59e0b', backgroundColor: 'rgba(245, 158, 11, 0.1)', fill: true, tension: 0.4 
                        },
                        { 
                            label: 'Ejecución', data: months.map(m => execByMonth[m]), 
                            borderColor: '#10b981', backgroundColor: 'rgba(16, 185, 129, 0.2)', fill: true, tension: 0.4 
                        }
                    ]
                },
                options: { 
                    responsive: true, maintainAspectRatio: false, 
                    plugins: { 
                        legend: { labels: { color: '#0f172a', font: { size: 10, weight: 'bold' } } },
                        datalabels: { display: false }
                    },
                    scales: {
                        y: { grid: { color: 'rgba(255,255,255,0.05)' }, ticks: { color: '#94a3b8', font: { size: 10 } } },
                        x: { grid: { display: false }, ticks: { color: '#94a3b8' } }
                    }
                }
            });
        }
    }
}

function renderTable(data) {
    if (!tableHead || !tableBody) return;
    
    tableHead.innerHTML = "";
    tableBody.innerHTML = "";
    if (!data || data.length === 0) return;

    // Lógica especial para Gestión de Costos (Multi-tabla de la "Lista básica")
    if (currentView === 'costos' && data[0]._SECCION) {
        const sections = {};
        data.forEach(row => {
            const sec = row._SECCION || "General";
            if (!sections[sec]) sections[sec] = [];
            sections[sec].push(row);
        });

        const nameMapping = {
            "Tabla 1": "Parámetros de Selección",
            "Tabla 2": "Control de Proceso",
            "Tabla 3": "Control de Mensajes y Log",
            "Tabla 4": "Estadísticas de Ejecución"
        };
        
        const localColumnMap = {
            'KEY_TEXT': 'Atributo',
            'VALUE': 'Valor',
            'VALUE_TEXT': 'Descripción',
            'VAL1': 'Valor 1',
            'VAL2': 'Valor 2',
            'VAL3': 'Valor 3',
            'VAL4': 'Valor 4',
            'VAL5': 'Métrica/Cantidad'
        };

        let bHtml = "";
        for (let sec in sections) {
            let setCols = new Set();
            sections[sec].forEach(r => {
                for (let k in r) {
                    if (k !== '_SECCION' && r[k]) setCols.add(k);
                }
            });
            let secCols = Array.from(setCols);
            
            // Header de Sección
            const displaySec = nameMapping[sec] || sec;
            bHtml += `<tr style="background: rgba(255,255,255,0.05); text-transform: uppercase;">
                        <td colspan="${Math.max(secCols.length, 1)}" style="padding: 15px; color: var(--primary); text-align: left; font-weight: bold; border-bottom: 1px solid var(--border-color);">${displaySec}</td>
                      </tr>`;
            
            // Sub-headers de columnas
            if (secCols.length > 0) {
                bHtml += `<tr style="background: rgba(255,255,255,0.02);">`;
                secCols.forEach(c => { 
                    const label = localColumnMap[c] || columnMapping[c] || columnMapping[c.toUpperCase()] || c;
                    bHtml += `<th style="padding: 8px 15px; color: #8a9fc4; font-size: 0.8rem; border-bottom: 1px solid var(--border-color); text-transform: uppercase;">${label}</th>`; 
                });
                bHtml += `</tr>`;
                
                // Filas
                sections[sec].forEach(row => {
                    bHtml += "<tr>";
                    secCols.forEach(c => {
                        let val = row[c] || "";
                        if (String(val).trim() === "0" && sec === "Tabla 3") val = ""; // clean up zeros in messages
                        bHtml += `<td style="padding: 10px 15px;">${val}</td>`;
                    });
                    bHtml += "</tr>";
                });
            }
        }
        tableBody.innerHTML = bHtml;
        return;
    }

    
    const headers = globalColumns.length > 0 ? globalColumns : Object.keys(data[0]);
    let hRow = "<tr>";
    headers.forEach(h => { 
        const hClean = h.toString().trim();
        const label = columnMapping[hClean] || columnMapping[hClean.toUpperCase()] || hClean;
        hRow += `<th>${label}</th>`; 
    });
    hRow += "</tr>";
    tableHead.innerHTML = hRow;
    
    let bHtml = "";
    data.slice(0, 1500).forEach(row => {
        let bRow = "<tr>";
        headers.forEach(h => { 
            let val = row[h] || "";
            if (h === 'STTXT' || h === 'STAT') {
                const s = val.toUpperCase();
                let cls = "bajo";
                if (s.includes("CRIT") || s.includes("URG")) cls = "critico";
                else if (s.includes("EMER") || s.includes("CERR")) cls = "activo";
                val = `<span class="chip ${cls}">${val}</span>`;
            } else if (h === 'STOCK_OK') {
                const ok = val === true || val === 'true';
                const cls = ok ? "activo" : "critico";
                const text = ok ? "✓ DISPONIBLE" : "✗ FALTANTE";
                val = `<span class="chip ${cls}">${text}</span>`;
            } else if (h === '_MATCH_STATUS') {
                if (val === 'NO_ENCONTRADO_MB52') {
                    val = `<span class="chip bajo" style="background:rgba(215, 200, 178, 0.15); color:#D7C8B2; border-color:#D7C8B2;">SIN REGISTRO MB52</span>`;
                } else if (val === 'ENCONTRADO') {
                    val = `<span class="chip activo" style="background:rgba(16, 185, 129, 0.1); color:#10b981;">VINCULADO</span>`;
                }
            } else if (['GESPLN', 'GKSTI', 'COST_PLAN', 'COST_REAL', 'Val/MonS-C', 'WKG001', 'WKG_0', 'VALOR MONEDA CO', 'VAL. MONEDA CO', 'SALK3_MB52', 'WTGBTR', 'KSTAR', 'WRGBTR'].includes(h.toUpperCase()) || [ 'WKG_0', 'VALOR MONEDA CO', 'VAL. MONEDA CO', 'WTGBTR', 'WRGBTR'].includes(h)) {
                // Si es KSTAR (Clase de coste), es un código, no formatear como moneda, pero otros sí
                if (h.toUpperCase() === 'KSTAR') {
                    val = val; 
                } else {
                    const rawVal = String(val).replace(/[$.]/g, '').replace(',', '.');
                    val = formatNumber(rawVal, true);
                }
            } else if (['LABST_MB52', 'STOCK_DELTA', 'BDMNG', 'ENMNG', 'VMENG', 'LABST', 'MBGBTR', 'MEGBTR'].includes(h.toUpperCase()) || h === 'MBGBTR' || h === 'MEGBTR') {
                const rawVal = String(val).replace(/[$.]/g, '').replace(',', '.');
                val = formatNumber(rawVal, false);
            }
            bRow += `<td>${val}</td>`; 
        });
        bRow += "</tr>";
        bHtml += bRow;
    });
    tableBody.innerHTML = bHtml;
    
    // Sincronizar barra de desplazamiento superior
    syncTopScroll();
}

function syncTopScroll() {
    const topScroll = document.getElementById('top-scrollbar-container');
    const tableWrapper = document.getElementById('table-wrapper');
    const dummy = document.getElementById('top-scrollbar-dummy');
    const table = document.getElementById('data-table');
    
    if (!topScroll || !tableWrapper || !dummy || !table) return;
    
    // Ajustar el ancho del dummy para que coincida con la tabla
    setTimeout(() => {
        dummy.style.width = table.offsetWidth + 'px';
        
        // Mostrar/Ocultar el scroll superior si no es necesario
        if (table.offsetWidth <= tableWrapper.offsetWidth) {
            topScroll.style.display = 'none';
        } else {
            topScroll.style.display = 'block';
        }
    }, 100);

    // Sincronizar scroll
    topScroll.onscroll = function() {
        tableWrapper.scrollLeft = topScroll.scrollLeft;
    };
    tableWrapper.onscroll = function() {
        topScroll.scrollLeft = tableWrapper.scrollLeft;
    };
}

function exportToCSV() {
    if (globalData.length === 0) return;
    const headers = globalColumns.length > 0 ? globalColumns : Object.keys(globalData[0]);
    let csvContent = headers.map(h => columnMapping[h] || h).join(",") + "\n";
    
    globalData.forEach(row => {
        csvContent += headers.map(h => `"${(row[h] || "").toString().replace(/"/g, '""')}"`).join(",") + "\n";
    });
    
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement("a");
    const url = URL.createObjectURL(blob);
    link.setAttribute("href", url);
    link.setAttribute("download", `SAP_PM_Export_${new Date().toISOString().slice(0,10)}.csv`);
    link.click();
}

let currentPrintOrientation = 'portrait';

/**
 * Limpia el contenedor unificado de reportes para evitar contaminación de contenido.
 */
function clearAllPrintContainers() {
    console.log("[CLEANUP] Iniciando limpieza total de contenedores de impresión...");
    const containers = [
        'unified-report-print', 
        'executive-report-print'
    ];
    
    containers.forEach(id => {
        const el = document.getElementById(id);
        if (el) {
            // Limpieza agresiva: remover todos los hijos
            while (el.firstChild) {
                el.removeChild(el.firstChild);
            }
            el.innerHTML = '';
            el.className = '';
            el.style.display = 'none';
            el.classList.remove('active-print', 'report-container-active', 'portrait-context', 'landscape-context');
        }
    });
    
    // Limpiar el body de cualquier rastro
    document.body.classList.remove('printing-dashboard', 'portrait-context', 'landscape-context');
    console.log("[CLEANUP] Limpieza completada.");
}

// Limpiar estados de impresión tras cerrar el diálogo
window.onafterprint = () => {
    document.body.classList.remove('printing-dashboard');
};




function exportToPDF() {
    clearAllPrintContainers();
    document.body.classList.add('printing-dashboard');
    window.print();
}

function openCostosModal() {
    document.getElementById('modal-costos').classList.add('open');
    const hoy = new Date();
    document.getElementById('costos-ejercicio').value = hoy.getFullYear();
    document.getElementById('costos-periodo').value = hoy.getMonth() + 1;  // mes actual (1-12)
}

function closeCostosModal() {
    document.getElementById('modal-costos').classList.remove('open');
}

function getLastDayOfMonth(month, year) {
    const lastDay = new Date(year, month, 0).getDate();
    const mm = String(month).padStart(2, '0');
    return `${lastDay}.${mm}.${year}`;
}

function submitCostosForm() {
    const variante = document.getElementById('costos-variante').value;
    const periodo = document.getElementById('costos-periodo').value;
    const ejercicio = document.getElementById('costos-ejercicio').value;

    if (!periodo || !ejercicio) {
        alert("Por favor, complete el Período y el Ejercicio.");
        return;
    }

    const fechaValor = getLastDayOfMonth(parseInt(periodo), parseInt(ejercicio));
    closeCostosModal();
    fetchData('costos', { variante, periodo, ejercicio, fechaValor });
}

function openKob1Modal() {
    document.getElementById('modal-kob1').classList.add('open');
    
    // Sugerir por defecto el mes actual (del 1 al 30/31)
    const hoy = new Date();
    const mm = String(hoy.getMonth() + 1).padStart(2, '0');
    const yyyy = hoy.getFullYear();
    const lastDay = new Date(yyyy, hoy.getMonth() + 1, 0).getDate();
    
    document.getElementById('kob1-fecha-desde').value = `01.${mm}.${yyyy}`;
    document.getElementById('kob1-fecha-hasta').value = `${lastDay}.${mm}.${yyyy}`;
}

function closeKob1Modal() {
    document.getElementById('modal-kob1').classList.remove('open');
}

function submitKob1Form() {
    const fechaDesde = document.getElementById('kob1-fecha-desde').value;
    const fechaHasta = document.getElementById('kob1-fecha-hasta').value;

    if (!fechaDesde || !fechaHasta) {
        alert("Por favor, complete ambas fechas.");
        return;
    }

    closeKob1Modal();
    fetchData('kob1', { fechaDesde, fechaHasta });
}

function resetFilters() {
    selectedFilters = {
        proceso: [],
        grupo: [],
        autor: [],
        clase: [],
        status: [],
        orden: [],
        inicio: [],
        fin: []
    };

    // Reset Analíticos
    analyticalFilters.paretoActive = false;
    analyticalFilters.healthStatus = 'all';
    analyticalFilters.paretoSet = new Set();
    
    const paretoToggle = document.getElementById('pareto-toggle');
    if (paretoToggle) paretoToggle.parentElement.classList.remove('active');
    const paretoBadge = document.getElementById('pareto-badge');
    if (paretoBadge) { paretoBadge.textContent = "Inactivo"; paretoBadge.style.background = "rgba(59,130,246,0.2)"; }
    
    document.querySelectorAll('.health-btn').forEach(b => b.setAttribute('data-active', 'false'));
    const healthAll = document.getElementById('health-all');
    if (healthAll) healthAll.setAttribute('data-active', 'true');
    
    const magnitudeFilter = document.getElementById('magnitude-filter');
    if (magnitudeFilter) magnitudeFilter.value = 'all';


    const searchInput = document.getElementById('text-search-input');
    if (searchInput) searchInput.value = "";

    document.querySelectorAll('.multi-select-dropdown input[type="checkbox"]').forEach(cb => cb.checked = false);
    
    // Reset labels
    const labels = {
        'proceso-label': 'Seleccionar Procesos...',
        'grupo-label': 'Mostrar Todos',
        'autor-label': 'Mostrar Todos',
        'clase-label': 'Mostrar Todos',
        'orden-label': 'Mostrar Todos',
        'status-label': 'Mostrar Todos'
    };
    
    for (const [id, text] of Object.entries(labels)) {
        const el = document.getElementById(id);
        if (el) el.textContent = text;
    }
}

function handleChartClick(key, value, dropdownId) {
    const dropdown = document.getElementById(dropdownId);
    if (!dropdown) return;
    
    // Comportamiento "Single Select" desde Gráfico: Limpiar selecciones previas
    if (currentView === 'iwbk') {
        if (key === 'status') {
            selectedFilters.status = [];
            // Correlación dinámica: Encontrar qué textos técnicos corresponden a la categoría del semáforo
            const matchingStatuses = new Set();
            globalData.forEach(item => {
                const lights = (item.LIGHTS || "").toString();
                let cat = 'Faltante (Crítico)';
                if (lights.includes("3") || lights.includes("GREEN") || lights.includes("@08@")) cat = 'Disponible (OK)';
                else if (lights.includes("2") || lights.includes("YELLOW") || lights.includes("@09@")) cat = 'Aviso (Próximo)';
                
                if (cat === value) {
                    const text = String(item.STTXT || item['ESTADO SISTEMA'] || "").trim();
                    if (text) matchingStatuses.add(text.toUpperCase());
                }
            });

            dropdown.querySelectorAll('input').forEach(cb => {
                const cbVal = String(cb.value).toUpperCase().trim();
                const match = matchingStatuses.has(cbVal);
                cb.checked = match;
                if (match) selectedFilters.status.push(cb.value);
            });
            updateFilterArray('status', {checked: null}, 'status-label', 'Mostrar Todos');
            return;
        }
        
        if (key === 'proceso') {
            selectedFilters.proceso = [];
            const upperVal = String(value).toUpperCase().trim();
            dropdown.querySelectorAll('input').forEach(cb => {
                const match = (String(cb.value).toUpperCase().trim() === upperVal);
                cb.checked = match;
                if (match) selectedFilters.proceso.push(cb.value);
            });
            updateFilterArray('proceso', {checked: null}, 'proceso-label', 'Seleccionar Procesos...');
            return;
        }
    }

    // Mapeo Inverso para Grupo de Planificación (Nombre -> ID)
    let finalValue = value;
    if (key === 'grupo' && currentView !== 'iwbk') {
        const reverseMapping = {
            "Mecánico": "100", "Eléctrico": "200", "Instrumentista": "300",
            "Calidad": "400", "Equipos Móviles": "500", "Confiabilidad": "600",
            "Minas": "700", "Flota": "800"
        };
        if (value.startsWith("GRUPO ")) finalValue = value.replace("GRUPO ", "");
        else finalValue = reverseMapping[value] || value;
    }
    
    const checkbox = Array.from(dropdown.querySelectorAll('input[type="checkbox"]'))
                          .find(cb => cb.value === finalValue);
    
    if (checkbox) {
        checkbox.checked = !checkbox.checked;
        if (key === 'proceso') updateProcesoFilter(checkbox);
        else if (key === 'grupo') updateGrupoFilter(checkbox);
    }
}
/**
 * Anima un valor numérico desde un inicio hasta un fin.
 */
function animateValue(id, start, end, duration, suffix = "") {
    const obj = document.getElementById(id);
    if (!obj) return;
    
    let startTimestamp = null;
    const step = (timestamp) => {
        if (!startTimestamp) startTimestamp = timestamp;
        const progress = Math.min((timestamp - startTimestamp) / duration, 1);
        const value = Math.floor(progress * (end - start) + start);
        
        if (suffix === "$$") {
            obj.innerHTML = formatCurrencyExpert(value);
        } else if (suffix === "$") {
            obj.innerHTML = formatNumber(value, true);
        } else {
            obj.innerHTML = formatNumber(value) + suffix;
        }
        
        if (progress < 1) {
            window.requestAnimationFrame(step);
        }
    };
    window.requestAnimationFrame(step);
}

// ============================================================
// COPIAR AL PORTAPAPELES (para SAP)
// ============================================================

async function copyMaterials() {
    const materials = [...new Set(
        lastFilteredData
            .map(r => (r.MATNR || '').trim())
            .filter(v => v !== '')
    )];

    if (materials.length === 0) {
        showToast('No hay materiales puros en la vista actual.', 'warning');
        return;
    }

    const text = materials.join('\n');

    try {
        await navigator.clipboard.writeText(text);
        showToast(`✅ ${materials.length} materiales copiados — listos para pegar en SAP`, 'success');
        
        const btn = document.getElementById('copy-materials-btn');
        if (btn) {
            const originalHTML = btn.innerHTML;
            btn.innerHTML = `<i class='bx bx-check-double'></i> ¡Copiados!`;
            btn.style.background = 'rgba(6, 182, 212, 0.3)';
            btn.style.borderColor = 'rgba(6, 182, 212, 0.7)';
            setTimeout(() => {
                btn.innerHTML = originalHTML;
                btn.style.background = '';
                btn.style.borderColor = '';
            }, 2000);
        }
    } catch (err) {
        // Fallback
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0;';
        document.body.appendChild(ta);
        ta.select();
        try {
            document.execCommand('copy');
            showToast(`✅ ${materials.length} materiales copiados`, 'success');
        } catch {
            showToast('❌ No se pudo copiar.', 'error');
        }
        document.body.removeChild(ta);
    }
}

/**
 * Copia todos los numeros de Orden de Trabajo (AUFNR) visibles
 * al portapapeles en formato compatible con seleccion multiple de SAP.
 * Formato: un numero por linea, sin duplicados, sin vacios.
 */
async function copyOrders() {
    let dataToUse = lastFilteredData.length > 0 ? lastFilteredData : globalData;
    let orders = [];

    if (currentView === 'costos') {
        // Para Costos: Extraer SEND_ID y limpiar caracteres no numéricos
        orders = [...new Set(
            dataToUse
                .map(r => {
                    const raw = (r.SEND_ID || r['Orden'] || '').toString().trim();
                    return raw.replace(/[^0-9]/g, ''); // Solo números
                })
                .filter(v => v !== '')
        )];
    } else {
        // Para otros módulos (Avisos/Órdenes/IWBK): Usar AUFNR
        orders = [...new Set(
            dataToUse
                .map(r => (r.AUFNR || r['ORDEN'] || '').toString().trim())
                .filter(v => v !== '' && v !== '0')
        )];
    }

    if (orders.length === 0) {
        showToast('No hay números de orden válidos en la vista actual.', 'warning');
        return;
    }

    const text = orders.join('\n');

    try {
        await navigator.clipboard.writeText(text);
        showToast(`✅ ${orders.length} órdenes copiadas (Solo Números) — listas para SAP`, 'success');
        
        const btn = document.getElementById('copy-orders-btn');
        if (btn) {
            const originalHTML = btn.innerHTML;
            btn.innerHTML = `<i class='bx bx-check-double'></i> ¡Números Copiados!`;
            btn.style.background = 'rgba(16, 185, 129, 0.3)';
            btn.style.borderColor = 'rgba(16, 185, 129, 0.7)';
            setTimeout(() => {
                btn.innerHTML = originalHTML;
                btn.style.background = '';
                btn.style.borderColor = '';
            }, 2000);
        }
    } catch (err) {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0;';
        document.body.appendChild(ta);
        ta.select();
        try {
            document.execCommand('copy');
            showToast(`✅ ${orders.length} órdenes copiadas`, 'success');
        } catch {
            showToast('❌ No se pudo copiar.', 'error');
        }
        document.body.removeChild(ta);
    }
}


// ============================================================
// MÓDULO: PERSISTENCIA Y CRUCE IWBK × MB52
// ============================================================

/**
 * Guarda el snapshot actual de IWBK en el servidor (disco local).
 * Permite que la próxima ejecución de MB52 y el Match usen estos datos
 * sin necesidad de re-extraer IWBK desde SAP.
 */
async function saveIWBKSnapshot() {
    const iwbkData = moduleStore.data['iwbk'];
    const iwbkCols = moduleStore.columns['iwbk'];

    if (!iwbkData || iwbkData.length === 0) {
        showToast('⚠️ No hay datos IWBK cargados. Extrae IWBK primero.', 'warning');
        return;
    }
    if (!activeBaseURL) {
        showToast('🔴 Sin conexión al servidor SAP.', 'error');
        return;
    }

    showToast(`💾 Guardando snapshot de ${iwbkData.length} registros IWBK...`, 'info');

    try {
        const res = await fetch(`${activeBaseURL}/api/pm/save-iwbk`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ data: iwbkData, columns: iwbkCols })
        });
        const result = await res.json();
        if (result.success) {
            const ts = result.saved_at ? new Date(result.saved_at).toLocaleString('es-CO') : '';
            showToast(`✅ Snapshot IWBK guardado (${iwbkData.length} reg.) — ${ts}`, 'success');
            // Actualizar indicador de snapshot en el botón
            const badge = document.getElementById('iwbk-snapshot-badge');
            if (badge) {
                badge.textContent = `Guardado: ${iwbkData.length} reg.`;
                badge.style.display = 'inline-block';
            }
        } else {
            showToast(`❌ Error guardando snapshot: ${result.error}`, 'error');
        }
    } catch (err) {
        showToast(`❌ Error de red: ${err.message}`, 'error');
    }
}

/**
 * Carga el snapshot IWBK guardado en disco y lo restaura en el dashboard
 * como si hubiera sido extraído en esta sesión.
 */
async function loadIWBKSnapshot() {
    if (!activeBaseURL) {
        showToast('🔴 Sin conexión al servidor SAP.', 'error');
        return;
    }

    showToast('📂 Cargando snapshot IWBK desde disco...', 'info');

    try {
        const res = await fetch(`${activeBaseURL}/api/pm/iwbk-snapshot`);
        const result = await res.json();

        if (!result.success) {
            showToast(`⚠️ ${result.error}`, 'warning');
            return;
        }

        const data    = result.data    || [];
        const columns = result.columns || [];
        const savedAt = result.saved_at ? new Date(result.saved_at).toLocaleString('es-CO') : '?';

        // Restaurar en el store modular
        moduleStore.data['iwbk']    = data;
        moduleStore.columns['iwbk'] = columns;
        globalData    = data;
        globalColumns = columns;
        currentView   = 'iwbk';

        switchTab('metrics', true);
        hideAll();
        resetFilters();
        populateFilterOptions();
        document.getElementById('filter-container')?.classList.remove('hidden');
        document.getElementById('export-actions-container')?.classList.remove('hidden');

        tableTitle.textContent = `IWBK (Snapshot ${savedAt}) — ${data.length} registros`;
        connectionStatus.innerHTML = `<span class="dot" style="background:#22d3ee"></span> ✅ Snapshot IWBK cargado desde disco`;
        connectionStatus.style.color = '#22d3ee';

        if (data.length > 0) {
            applyFilters();
            dataTable.classList.remove('hidden');
        }

        showToast(`✅ ${data.length} registros IWBK restaurados (guardado: ${savedAt})`, 'success');

        // Actualizar badge
        const badge = document.getElementById('iwbk-snapshot-badge');
        if (badge) {
            badge.textContent = `Snapshot: ${data.length} reg. @ ${savedAt}`;
            badge.style.display = 'inline-block';
        }
    } catch (err) {
        showToast(`❌ Error cargando snapshot: ${err.message}`, 'error');
    }
}

/**
 * Ejecuta el cruce IWBK × MB52:
 * - Toma los datos MB52 del moduleStore (si existen) o de globalData
 * - Envía al backend, que hace el JOIN con el snapshot IWBK en disco
 * - Muestra el resultado cruzado en la tabla con semáforo de stock
 */
async function runIWBKMB52Match() {
    if (!activeBaseURL) {
        showToast('🔴 Sin conexión al servidor SAP.', 'error');
        return;
    }

    // Obtener datos MB52
    let mb52Data = moduleStore.data['mb52'] || [];
    if (mb52Data.length === 0 && currentView === 'mb52') {
        mb52Data = globalData || [];
    }

    if (mb52Data.length === 0) {
        showToast('⚠️ No hay datos MB52 cargados. Extrae MB52 primero.', 'warning');
        return;
    }

    // Comprobar que hay snapshot IWBK
    const iwbkSnap = moduleStore.data['iwbk'] || [];
    if (iwbkSnap.length === 0) {
        showToast('⚠️ No hay snapshot IWBK. Extrae IWBK y guarda el snapshot primero.', 'warning');
        return;
    }

    showToast(`🔗 Cruzando ${iwbkSnap.length} mat. IWBK × ${mb52Data.length} reg. MB52...`, 'info');

    switchTab('metrics', true);
    currentView = 'match';
    hideAll();
    loader.classList.remove('hidden');
    const loaderText = document.getElementById('loader-text');
    if (loaderText) loaderText.textContent = 'Ejecutando cruce IWBK × MB52 en servidor...';
    tableTitle.textContent = 'Cruzando IWBK × MB52...';

    try {
        const res = await fetch(`${activeBaseURL}/api/pm/match-iwbk-mb52`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mb52_data: mb52Data })
        });
        const result = await res.json();

        loader.classList.add('hidden');

        if (!result.success) {
            emptyState.classList.remove('hidden');
            emptyState.innerHTML = `<i class='bx bx-error-circle' style="color:red"></i>
                                    <p style="color:red">Error en cruce: ${result.error}</p>`;
            return;
        }

        const data    = result.data    || [];
        const cols    = result.columns || [];
        const stats   = result.stats   || {};

        // Guardar resultado del match en el store
        moduleStore.data['match']    = data;
        moduleStore.columns['match'] = cols;
        globalData    = data;
        globalColumns = cols;

        // Mostrar KPIs del match encima de la tabla
        const matchRate = stats.total_iwbk > 0 ? Math.round(stats.matched / stats.total_iwbk * 100) : 0;
        const stockOkRate = stats.total_iwbk > 0 ? Math.round(stats.stock_ok / stats.total_iwbk * 100) : 0;

        const matchKpiBanner = document.getElementById('match-kpi-banner');
        if (matchKpiBanner) {
            matchKpiBanner.innerHTML = `
                <div style="display:flex; gap:16px; flex-wrap:wrap; padding:20px 0; border-bottom:1px solid rgba(255,255,255,0.1); margin-bottom:20px;">
                    <div class="match-kpi-card" data-type="all" onclick="setQuickFilter(null)" style="background:rgba(255,255,255,0.05); border:1px solid rgba(255,255,255,0.1); border-radius:12px; padding:12px 20px; min-width:140px; text-align:center; cursor:pointer; transition:all 0.3s ease;">
                        <div style="font-size:1.6rem; font-weight:800; color:#fff;">${stats.total_iwbk}</div>
                        <div style="font-size:0.8rem; color:#fff; font-weight:600; text-transform:uppercase; letter-spacing:0.5px;">Total IWBK</div>
                    </div>
                    <div class="match-kpi-card" data-type="mb52" style="background:rgba(139,92,246,0.12); border:1px solid rgba(139,92,246,0.35); border-radius:12px; padding:12px 20px; min-width:140px; text-align:center; transition:all 0.3s ease;">
                        <div style="font-size:1.6rem; font-weight:800; color:#a78bfa;">${stats.total_mb52}</div>
                        <div style="font-size:0.8rem; color:#fff; font-weight:600; text-transform:uppercase; letter-spacing:0.5px;">Total MB52</div>
                    </div>
                    <div class="match-kpi-card" data-type="matched" onclick="setQuickFilter('matched')" style="background:rgba(16,185,129,0.12); border:1px solid rgba(16,185,129,0.35); border-radius:12px; padding:12px 20px; min-width:140px; text-align:center; cursor:pointer; transition:all 0.3s ease;">
                        <div style="font-size:1.6rem; font-weight:800; color:#10b981;">${stats.matched}</div>
                        <div style="font-size:0.8rem; color:#fff; font-weight:600; text-transform:uppercase; letter-spacing:0.5px;">Coincidentes (${matchRate}%)</div>
                    </div>
                    <div class="match-kpi-card" data-type="unmatched" onclick="setQuickFilter('unmatched')" style="background:rgba(239,68,68,0.15); border:1px solid rgba(239,68,68,0.35); border-radius:12px; padding:12px 20px; min-width:140px; text-align:center; cursor:pointer; transition:all 0.3s ease;">
                        <div style="font-size:1.6rem; font-weight:800; color:#ef4444;">${stats.unmatched}</div>
                        <div style="font-size:0.8rem; color:#fff; font-weight:600; text-transform:uppercase; letter-spacing:0.5px;">Sin Match MB52</div>
                    </div>
                    <div class="match-kpi-card" data-type="stock_ok" onclick="setQuickFilter('stock_ok')" style="background:rgba(34,211,238,0.12); border:1px solid rgba(34,211,238,0.35); border-radius:12px; padding:12px 20px; min-width:140px; text-align:center; cursor:pointer; transition:all 0.3s ease;">
                        <div style="font-size:1.6rem; font-weight:800; color:#22d3ee;">${stats.stock_ok}</div>
                        <div style="font-size:0.8rem; color:#fff; font-weight:600; text-transform:uppercase; letter-spacing:0.5px;">Stock OK (${stockOkRate}%)</div>
                    </div>
                    <div class="match-kpi-card" data-type="stock_nok" onclick="setQuickFilter('stock_nok')" style="background:rgba(245,158,11,0.15); border:1px solid rgba(245,158,11,0.35); border-radius:12px; padding:12px 20px; min-width:140px; text-align:center; cursor:pointer; transition:all 0.3s ease;">
                        <div style="font-size:1.6rem; font-weight:800; color:#f59e0b;">${stats.stock_nok}</div>
                        <div style="font-size:0.8rem; color:#fff; font-weight:600; text-transform:uppercase; letter-spacing:0.5px;">Stock Faltante</div>
                    </div>
                </div>
            `;
            matchKpiBanner.style.display = 'block';
        }

        resetFilters();
        populateFilterOptions();
        document.getElementById('filter-container')?.classList.remove('hidden');
        document.getElementById('export-actions-container')?.classList.remove('hidden');

        tableTitle.textContent = `Cruce IWBK × MB52 — ${data.length} materiales (${matchRate}% cobertura)`;
        connectionStatus.innerHTML = `<span class="dot" style="background:#10b981"></span> ✅ ${result.message}`;
        connectionStatus.style.color = '#10b981';

        if (data.length > 0) {
            applyFilters();
            dataTable.classList.remove('hidden');
            showToast(`✅ Match completado: ${stats.matched} con stock · ${stats.stock_ok} listos · ${stats.unmatched} críticos`, 'success');
        } else {
            emptyState.classList.remove('hidden');
        }
    } catch (err) {
        loader.classList.add('hidden');
        emptyState.classList.remove('hidden');
        emptyState.innerHTML = `<i class='bx bx-error-circle' style="color:red"></i>
                                <p style="color:red">Error de red en cruce: ${err.message}</p>`;
    }
}

/**
 * Muestra una notificacion tipo toast en la esquina inferior derecha.
 * @param {string} message - Texto a mostrar
 * @param {'success'|'warning'|'error'} type - Tipo de notificacion
 */
function showToast(message, type = 'success') {
    // Eliminar toasts anteriores del mismo tipo para no acumular
    document.querySelectorAll('.sap-toast').forEach(t => t.remove());

    const colors = {
        success: { bg: 'rgba(16,185,129,0.15)', border: 'rgba(16,185,129,0.5)', text: '#10b981' },
        warning: { bg: 'rgba(245,158,11,0.15)', border: 'rgba(245,158,11,0.5)', text: '#f59e0b' },
        error:   { bg: 'rgba(239,68,68,0.12)',  border: 'rgba(239,68,68,0.5)',   text: '#ef4444' }
    };
    const c = colors[type] || colors.success;

    const toast = document.createElement('div');
    toast.className = 'sap-toast';
    toast.textContent = message;
    toast.style.cssText = `
        position: fixed; bottom: 28px; right: 28px; z-index: 9999;
        background: ${c.bg}; border: 1px solid ${c.border}; color: ${c.text};
        padding: 12px 20px; border-radius: 10px; font-size: 0.875rem; font-weight: 600;
        font-family: 'Inter', sans-serif; backdrop-filter: blur(12px);
        box-shadow: 0 8px 32px rgba(0,0,0,0.4);
        transform: translateY(20px); opacity: 0;
        transition: transform 0.3s ease, opacity 0.3s ease;
        max-width: 380px; line-height: 1.4;
    `;

    document.body.appendChild(toast);
    // Animar entrada
    requestAnimationFrame(() => {
        requestAnimationFrame(() => {
            toast.style.transform = 'translateY(0)';
            toast.style.opacity = '1';
        });
    });
    // Animar salida y eliminar
    setTimeout(() => {
        toast.style.transform = 'translateY(20px)';
        toast.style.opacity = '0';
        setTimeout(() => toast.remove(), 350);
    }, 3500);
}
// ==========================================
// FUNCIONES DE INTELIGENCIA ANALITICA (ZCO09)
// ==========================================

function togglePareto() {
    analyticalFilters.paretoActive = !analyticalFilters.paretoActive;
    const container = document.querySelector('.toggle-container');
    const badge = document.getElementById('pareto-badge');
    
    if (analyticalFilters.paretoActive) {
        container.classList.add('active');
        badge.textContent = "ACTIVO";
        badge.style.background = "#3b82f6";
        badge.style.color = "#fff";
        showToast("💡 Estrategia Pareto Activada: Enfocando en el 80% del impacto financiero.", "info");
    } else {
        container.classList.remove('active');
        badge.textContent = "Inactivo";
        badge.style.background = "rgba(59,130,246,0.2)";
        badge.style.color = "#60a5fa";
    }
    applyFilters();
}

function setHealthFilter(state) {
    analyticalFilters.healthStatus = state;
    document.querySelectorAll('.health-btn').forEach(b => b.setAttribute('data-active', 'false'));
    document.getElementById('health-' + state)?.setAttribute('data-active', 'true');
    applyFilters();
}

/**
 * Calcula el subconjunto de ítems que representan el 80% del gasto total.
 * @param {Array} data - Dataset pre-filtrado por criterios descriptivos.
 */
function calculateParetoSet(data) {
    if (!data || data.length === 0) {
        analyticalFilters.paretoSet = new Set();
        return;
    }

    // Clonar y ordenar por gasto real descendente
    const sorted = [...data].sort((a, b) => getFinanceValues(b).exec - getFinanceValues(a).exec);
    
    const totalCost = sorted.reduce((sum, item) => sum + getFinanceValues(item).exec, 0);
    const threshold = totalCost * 0.8;
    
    let cumulative = 0;
    const newSet = new Set();
    
    for (const item of sorted) {
        cumulative += getFinanceValues(item).exec;
        newSet.add(item);
        if (cumulative >= threshold) break;
    }
    
    analyticalFilters.paretoSet = newSet;
}

function getMonthYearGrouping(dateStr) {
    if (!dateStr) return "Sin Fecha";
    const parts = dateStr.split('.');
    if (parts.length !== 3) return dateStr;
    const year = parts[2];
    const monthIdx = parseInt(parts[1]) - 1;
    const months = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];
    // Retornamos formato "YYYY-MM (Mes)" para que el sort() alfabético funcione cronológicamente
    return `${year}-${parts[1]} (${months[monthIdx]})`;
}

// ══════════════════════════════════════════════════════════════
//   KOB1 PIVOT TABLE ENGINE
// ══════════════════════════════════════════════════════════════

let _pivotCurrentView = 'resumen'; // Vista de resumen de órdenes solicitada por el usuario   // Mano de Obra por defecto como pidió el usuario
let _pivotData = [];               // snapshot de datos para el pivote
let pivotSelectedAccounts = new Set(); // Para el segmentador vertical estilo Excel

/**
 * Configura dimensiones fijas según la vista preconfigurada y renderiza.
 */
function switchPivotView(view) {
    _pivotCurrentView = view;

    // Actualizar botones de tabs
    document.querySelectorAll('.pivot-tab-btn').forEach(b => {
        b.classList.remove('active');
        if (b.id === 'ptab-' + view) b.classList.add('active');
    });
    const activeBtn = document.getElementById(`ptab-${view}`);
    if (activeBtn) activeBtn.classList.add('active');

    // Mostrar/Ocultar configurador libre
    const configPanel = document.getElementById('pivot-libre-config');
    if (configPanel) configPanel.style.display = (view === 'libre') ? 'flex' : 'none';

    // Configurar dimensiones según vista
    const rowSel = document.getElementById('pivot-row-dim');
    const colSel = document.getElementById('pivot-col-dim');
    const valSel = document.getElementById('pivot-value-dim');
    const aggSel = document.getElementById('pivot-agg-fn');
    const topSel = document.getElementById('pivot-topn');

    if (view === 'clase') {
        // Clase de Coste × Período — Suma de Valor CO
        if (rowSel) rowSel.value = 'KSTAR';
        if (colSel) colSel.value = window._kob1PeriodField || 'PERIO';
        if (valSel) valSel.value = window._kob1ValueField  || 'WTGBTR';
        if (aggSel) aggSel.value = 'sum';
        if (topSel) topSel.value = '20';
    } else if (view === 'orden') {
        // Orden × Período — Suma de Valor CO
        if (rowSel) rowSel.value = 'AUFNR';
        if (colSel) colSel.value = window._kob1PeriodField || 'PERIO';
        if (valSel) valSel.value = window._kob1ValueField  || 'WTGBTR';
        if (aggSel) aggSel.value = 'sum';
        if (topSel) topSel.value = '20';
    } else if (view === 'tipo') {
        // Tipo Objeto × Clase de Coste — Suma de Valor CO
        if (rowSel) rowSel.value = 'POBART_TXT';
        if (colSel) colSel.value = 'KSTAR';
        if (valSel) valSel.value = window._kob1ValueField  || 'WTGBTR';
        if (aggSel) aggSel.value = 'sum';
        if (topSel) topSel.value = '0';
    } else if (view === 'mo') {
        // Mano de Obra: Orden × Descripción con filtro MO
        if (rowSel) rowSel.value = 'AUFNR';
        if (colSel) colSel.value = 'CEL_KTXT'; // Ver por descripción de cuenta
        if (valSel) valSel.value = window._kob1ValueField || 'WTGBTR';
        if (aggSel) aggSel.value = 'sum';
        if (topSel) topSel.value = '0';
        
        // Auto-seleccionar cuentas que comienzan con MO en el segmentador
        pivotSelectedAccounts.clear();
        if (_pivotData.length > 0) {
            _pivotData.forEach(r => {
                const acc = (r.CEL_KTXT || "").toString();
                if (acc.toUpperCase().startsWith("MO")) {
                    pivotSelectedAccounts.add(acc);
                }
            });
        }
        populatePivotSlicer(_pivotData); // Refrescar visual del slicer
    } else if (view === 'resumen') {
        // Nueva vista simplificada solicitada por el usuario
        const summaryContainer = document.getElementById('kob1-order-summary-container');
        if (summaryContainer) summaryContainer.style.display = 'block';
        
        const viewTabs = document.getElementById('pivot-view-tabs');
        if (viewTabs) viewTabs.style.display = 'flex';
        const slicerPanel = document.getElementById('pivot-slicer-panel');
        if (slicerPanel) slicerPanel.style.display = 'none';
        const summaryKPIs = document.getElementById('pivot-summary-kpis');
        if (summaryKPIs) summaryKPIs.style.display = 'none';
        
        const pivotMain = document.getElementById('pivot-main-content');
        if (pivotMain) pivotMain.style.display = 'none';
        
        renderKOB1SummaryTable(_pivotData);
        return;
    } else if (view === 'presupuesto') {
        // Nueva vista de comparación Presupuesto vs Ejecución
        const budgetContainer = document.getElementById('kob1-budget-comparison-container');
        if (budgetContainer) budgetContainer.style.display = 'block';
        
        const summaryContainer = document.getElementById('kob1-order-summary-container');
        if (summaryContainer) summaryContainer.style.display = 'none';
        
        const viewTabs = document.getElementById('pivot-view-tabs');
        if (viewTabs) viewTabs.style.display = 'flex'; // Mantener tabs para volver
        
        const slicerPanel = document.getElementById('pivot-slicer-panel');
        if (slicerPanel) slicerPanel.style.display = 'none';
        const summaryKPIs = document.getElementById('pivot-summary-kpis');
        if (summaryKPIs) summaryKPIs.style.display = 'none';
        const pivotMain = document.getElementById('pivot-main-content');
        if (pivotMain) pivotMain.style.display = 'none';
        
        renderBudgetComparisonTable(_pivotData);
        return;
    } else {
        // Vistas de pivote normales
        const budgetContainer = document.getElementById('kob1-budget-comparison-container');
        if (budgetContainer) budgetContainer.style.display = 'none';
        
        const summaryContainer = document.getElementById('kob1-order-summary-container');
        if (summaryContainer) summaryContainer.style.display = 'none';
        
        const viewTabs = document.getElementById('pivot-view-tabs');
        if (viewTabs) viewTabs.style.display = 'flex';
        const slicerPanel = document.getElementById('pivot-slicer-panel');
        if (slicerPanel) slicerPanel.style.display = 'flex';
        const summaryKPIs = document.getElementById('pivot-summary-kpis');
        if (summaryKPIs) summaryKPIs.style.display = 'grid';
        const pivotMain = document.getElementById('pivot-main-content');
        if (pivotMain) pivotMain.style.display = 'flex';
    }

    renderPivotTable();
}

/**
 * Sincroniza y persiste la relación entre Orden y Receptor de Gasto
 * proveniente del módulo de Costos (ZCO03_KO8G).
 */
function syncOrderReceptorMapping(data) {
    if (!data || data.length === 0) return;
    
    let updated = false;
    data.forEach(item => {
        // SEND_ID suele ser "ORD 1002711", extraemos solo el número
        const rawId = item.SEND_ID || item['ID Emisor'] || item['ID EMISOR'] || '';
        const orderNum = rawId.toString().replace(/\D/g, ''); 
        
        const receptorTxt = item.REC_TXT || item['Txt. Receptor'] || item['TXT. RECEPTOR'] || '';
        const receptorId = item.REC_ID || item['ID Receptor'] || item['ID RECEPTOR'] || '';
        
        if (orderNum && receptorTxt) {
            const current = orderReceptorMap[orderNum];
            const isNew = !current || 
                          (typeof current === 'string' && current !== receptorTxt) || 
                          (typeof current === 'object' && (current.name !== receptorTxt || current.id !== receptorId));
            
            if (isNew) {
                orderReceptorMap[orderNum] = { name: receptorTxt, id: receptorId || '' };
                updated = true;
            }
        }
    });
    
    if (updated) {
        localStorage.setItem('sap_order_receptor_map', JSON.stringify(orderReceptorMap));
        // También actualizar el mapa de nombres
        Object.values(orderReceptorMap).forEach(m => {
            if (m.name && m.id) receptorNameToIdMap[m.name] = m.id;
        });
        console.log("Mapeo de Receptores (y nombres) actualizado.");
    }
}

/**
 * Renderiza la tabla resumen agrupada por Receptor (Activo/Proceso) con órdenes desplegables.
 */

function renderKOB1SummaryTable(data) {
    const wrapper = document.getElementById('kob1-summary-table-wrapper');
    const miniKpis = document.getElementById('kob1-summary-metrics');
    if (!wrapper) return;

    if (!data || data.length === 0) {
        wrapper.innerHTML = '<div style="padding:40px; text-align:center; color:var(--text-secondary);">No hay datos para resumir.</div>';
        return;
    }

    // 1. Agregación multinivel: Receptor -> Orden
    const receptorSummary = {}; 
    let grandMO = 0, grandMat = 0, grandTotal = 0;

    data.forEach(item => {
        const orderNum = (item['AUFNR'] || item['ORDEN'] || 'Sin Orden').toString();
        const mapping = orderReceptorMap[orderNum];
        const receptorName = (mapping && typeof mapping === 'object') ? mapping.name : (mapping || 'Sin Sincronizar (KO88)');
        const receptorId = (mapping && typeof mapping === 'object') ? mapping.id : '';
        
        if (!receptorSummary[receptorName]) {
            receptorSummary[receptorName] = { mo: 0, mat: 0, total: 0, id: receptorId, orders: {} };
        }
        
        if (!receptorSummary[receptorName].orders[orderNum]) {
            receptorSummary[receptorName].orders[orderNum] = { mo: 0, mat: 0, total: 0 };
        }

        const moVal = parseSAPNumber(item['WKFBTR'] || item['WTGBTR'] || item['Val.f/mon.so.CO'] || '0');
        const matVal = parseSAPNumber(item['WKVBTR'] || item['Valor var./mon.soc.CO'] || '0');
        const totalVal = parseSAPNumber(item['WRGBTR'] || item['Valor/mon.inf.'] || '0');

        receptorSummary[receptorName].mo += moVal;
        receptorSummary[receptorName].mat += matVal;
        receptorSummary[receptorName].total += totalVal;
        
        receptorSummary[receptorName].orders[orderNum].mo += moVal;
        receptorSummary[receptorName].orders[orderNum].mat += matVal;
        receptorSummary[receptorName].orders[orderNum].total += totalVal;

        grandMO += moVal;
        grandMat += matVal;
        grandTotal += totalVal;
    });

    // 2. Ordenar receptores por gasto total desc
    const sortedReceptors = Object.keys(receptorSummary).map(name => ({
        name,
        ...receptorSummary[name]
    })).sort((a, b) => b.total - a.total);

    // 3. Generar HTML
    const fmt = (n) => formatNumber(n, true);
    
    let html = `
        <table class="kob1-summary-table">
            <thead>
                <tr>
                    <th style="width:40px;"></th>
                    <th>Receptor de Gasto / Orden</th>
                    <th class="num-col">Valor Mano de Obra</th>
                    <th class="num-col">Valor Materiales y Servicio</th>
                    <th class="num-col">Valor Total Mtto</th>
                </tr>
            </thead>
            <tbody>
    `;

    sortedReceptors.forEach((rec, idx) => {
        const recId = `rec-group-${idx}`;
        
        // Fila Maestra (Receptor)
        html += `
            <tr onclick="toggleOrderSummaryRows('${recId}', this)" style="cursor:pointer; background:rgba(255,255,255,0.02);">
                <td style="text-align:center; color:var(--brand-red); font-size:1.1rem;"><i class='bx bx-chevron-right toggle-icon'></i></td>
                <td style="font-weight:700; color:#fff; font-size:0.95rem;">${rec.name} <small style="display:block; opacity:0.5; font-weight:400; font-size:0.7rem;">${rec.id}</small></td>
                <td class="amount-cell" style="font-weight:700;">${fmt(rec.mo)}</td>
                <td class="amount-cell" style="font-weight:700;">${fmt(rec.mat)}</td>
                <td class="amount-cell total-cell" style="font-weight:800; color:var(--brand-red);">${fmt(rec.total)}</td>
            </tr>
        `;

        // Filas Detalle (Órdenes)
        const orderIds = Object.keys(rec.orders).sort((a, b) => rec.orders[b].total - rec.orders[a].total);
        orderIds.forEach(oNum => {
            const o = rec.orders[oNum];
            html += `
                <tr class="${recId}" style="display:none; background:rgba(0,0,0,0.15);">
                    <td></td>
                    <td style="padding-left:40px; font-size:0.8rem; color:#94a3b8;">
                        <i class='bx bx-subdirectory-right' style="opacity:0.5;"></i> 
                        Orden <span class="order-cell">${oNum}</span>
                    </td>
                    <td class="amount-cell" style="font-size:0.8rem; opacity:0.8;">${fmt(o.mo)}</td>
                    <td class="amount-cell" style="font-size:0.8rem; opacity:0.8;">${fmt(o.mat)}</td>
                    <td class="amount-cell" style="font-size:0.8rem; border-left:1px solid rgba(255,255,255,0.03); opacity:0.9;">${fmt(o.total)}</td>
                </tr>
            `;
        });
    });

    html += `
            </tbody>
            <tfoot>
                <tr>
                    <td></td>
                    <td>TOTAL GENERAL</td>
                    <td style="text-align:right;">${fmt(grandMO)}</td>
                    <td style="text-align:right;">${fmt(grandMat)}</td>
                    <td style="text-align:right; color:var(--brand-red);">${fmt(grandTotal)}</td>
                </tr>
            </tfoot>
        </table>
    `;

    wrapper.innerHTML = html;

    if (miniKpis) {
        miniKpis.innerHTML = `
            <div class="summary-badge-container">
                <div class="summary-badge"><i class='bx bx-buildings'></i> Receptores: <b>${sortedReceptors.length}</b></div>
                <div class="summary-badge"><i class='bx bx-list-ol'></i> Órdenes: <b>${data.length}</b></div>
                <div class="summary-badge"><i class='bx bx-trending-up'></i> Total: <b>${fmt(grandTotal)}</b></div>
            </div>
        `;
    }
}

/**
 * Toggle para expandir/colapsar órdenes dentro de un receptor
 */
function toggleOrderSummaryRows(groupId, rowElement) {
    const rows = document.querySelectorAll(`.${groupId}`);
    const icon = rowElement.querySelector('.toggle-icon');
    
    rows.forEach(r => {
        r.style.display = (r.style.display === 'none') ? 'table-row' : 'none';
    });
    
    if (icon) {
        if (icon.classList.contains('bx-chevron-right')) {
            icon.classList.replace('bx-chevron-right', 'bx-chevron-down');
            rowElement.style.background = 'rgba(239, 51, 64, 0.05)';
        } else {
            icon.classList.replace('bx-chevron-down', 'bx-chevron-right');
            rowElement.style.background = 'rgba(255,255,255,0.02)';
        }
    }
}

/**
 * Motor principal: construye la tabla pivote en el DOM.
 */
function renderPivotTable() {
    const data = _pivotData;
    if (!data || data.length === 0) return;

    const rowKey = document.getElementById('pivot-row-dim')?.value || 'KSTAR';
    const colKey = document.getElementById('pivot-col-dim')?.value || 'PERIO';
    const valKey = document.getElementById('pivot-value-dim')?.value || 'WTGBTR';
    const aggFn  = document.getElementById('pivot-agg-fn')?.value  || 'sum';
    const topN   = parseInt(document.getElementById('pivot-topn')?.value || '0');

    // Resolve labels using the existing columnMapping dictionary
    const rowLabel = (typeof columnMapping !== 'undefined' && columnMapping[rowKey]) || rowKey;
    const colLabel = (typeof columnMapping !== 'undefined' && columnMapping[colKey]) || colKey;

    const searchTerm = (document.getElementById('pivot-search-input')?.value || "").toLowerCase().trim();
    
    // ── 1. Construir mapa pivot: rowVal → colVal → [values]
    const pivotMap = {};     // { rowVal: { colVal: [numbers] } }
    const colSet   = new Set();
    const rowTotals = {};    // { rowVal: number } for Top-N
    
    // Si hay búsqueda O segmentador, filtrar el dataset antes de pivotar
    const dataToPivot = (searchTerm || pivotSelectedAccounts.size > 0)
        ? data.filter(item => {
            const acc = (item['CEL_KTXT'] || "").toString();
            // Filtro por segmentador (Slicer)
            if (pivotSelectedAccounts.size > 0 && !pivotSelectedAccounts.has(acc)) return false;
            
            // Filtro por búsqueda
            if (searchTerm) {
                const rowV = (item[rowKey] || "").toString().toLowerCase();
                const colV = (item[colKey] || "").toString().toLowerCase();
                const accounts = acc.toLowerCase();
                if (!rowV.includes(searchTerm) && !colV.includes(searchTerm) && !accounts.includes(searchTerm)) return false;
            }
            return true;
        })
        : data;

    dataToPivot.forEach(item => {
        let rv = (item[rowKey] || '').toString().trim() || '(Sin valor)';
        let cv = (item[colKey] || '').toString().trim() || '(Sin valor)';

        if (!pivotMap[rv]) pivotMap[rv] = {};
        if (!pivotMap[rv][cv]) pivotMap[rv][cv] = [];

        let num = 0;
        if (valKey === 'count') {
            num = 1;
        } else {
            const raw = (item[valKey] || '0').toString().trim();
            num = parseSAPNumber(raw);
        }
        pivotMap[rv][cv].push(num);
        colSet.add(cv);
        rowTotals[rv] = (rowTotals[rv] || 0) + num;
    });

    // ── 2. Ordenar columnas cronológicamente (periodo YYYY-PP)
    let cols = [...colSet].sort((a, b) => a.localeCompare(b, 'es', { numeric: true }));

    // ── 3. Ordenar filas por total descendente y aplicar Top-N
    let rows = Object.keys(pivotMap).sort((a, b) => (rowTotals[b] || 0) - (rowTotals[a] || 0));
    if (topN > 0) rows = rows.slice(0, topN);

    // ── 4. Aplicar función de agregación
    function aggregate(vals) {
        if (!vals || vals.length === 0) return null;
        if (aggFn === 'sum')   return vals.reduce((a, b) => a + b, 0);
        if (aggFn === 'count') return vals.length;
        if (aggFn === 'avg')   return vals.reduce((a, b) => a + b, 0) / vals.length;
        if (aggFn === 'max')   return Math.max(...vals);
        return 0;
    }

    // ── 5. Calcular totales globales por columna y por fila
    const colTotals = {};
    cols.forEach(c => { colTotals[c] = 0; });
    let grandTotal = 0;

    const matrix = rows.map(r => {
        const cells = cols.map(c => {
            const agg = aggregate(pivotMap[r][c]);
            if (agg !== null) {
                colTotals[c] += agg;
                grandTotal += agg;
            }
            return agg;
        });
        return { row: r, cells };
    });

    // ── 6. Calcular máximo global para heatmap
    const allVals = matrix.flatMap(m => m.cells).filter(v => v !== null);
    const maxVal = allVals.length ? Math.max(...allVals) : 1;

    // ── 7. Formato de número
    function fmt(val) {
        if (val === null || val === undefined) return '—';
        if (aggFn === 'count' || valKey === 'count') return val.toLocaleString('es-CO');
        return new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 }).format(val);
    }

    function heatClass(val) {
        if (val === null || maxVal === 0) return '';
        const pct = val / maxVal;
        if (pct > 0.8)  return 'pivot-cell-heat-5';
        if (pct > 0.6)  return 'pivot-cell-heat-4';
        if (pct > 0.4)  return 'pivot-cell-heat-3';
        if (pct > 0.2)  return 'pivot-cell-heat-2';
        if (pct > 0.05) return 'pivot-cell-heat-1';
        return '';
    }

    // ── 8. Renderizar HTML
    const table = document.getElementById('pivot-table');
    if (!table) return;

    // THEAD
    let html = `<thead><tr><th title="Dimensión fila: ${rowLabel}">${rowLabel}</th>`;
    cols.forEach(c => { html += `<th title="${colLabel}: ${c}">${c}</th>`; });
    html += `<th style="background:#0f172a; color:#ef3340; border-left:2px solid rgba(239,51,64,0.4);">TOTAL</th></tr></thead>`;

    // TBODY
    html += '<tbody>';
    matrix.forEach(({ row, cells }) => {
        html += `<tr><td title="${row}">${row}</td>`;
        const rowSum = cells.filter(v => v !== null).reduce((a, b) => a + b, 0);
        cells.forEach(val => {
            const cls = heatClass(val);
            html += `<td class="${cls}">${fmt(val)}</td>`;
        });
        html += `<td style="font-weight:700; color:var(--brand-red); background:rgba(239,51,64,0.04);">${fmt(rowSum)}</td>`;
        html += '</tr>';
    });
    html += '</tbody>';

    // TFOOT — totales por columna
    html += '<tfoot><tr><td>TOTAL</td>';
    cols.forEach(c => { html += `<td>${fmt(colTotals[c])}</td>`; });
    html += `<td>${fmt(grandTotal)}</td></tr></tfoot>`;

    table.innerHTML = html;

    // ── 9. Actualizar contador y summary KPIs
    const rowCount = document.getElementById('pivot-row-count');
    if (rowCount) rowCount.textContent = `${rows.length} filas · ${cols.length} columnas`;

    // Summary KPIs
    const kpiContainer = document.getElementById('pivot-summary-kpis');
    if (kpiContainer) {
        const topRow = matrix[0];
        const topRowSum = topRow ? topRow.cells.filter(v => v !== null).reduce((a,b) => a+b, 0) : 0;
        const topRowPct = grandTotal > 0 ? ((topRowSum / grandTotal) * 100).toFixed(1) : '0';
        const nonZeroCols = cols.filter(c => colTotals[c] > 0).length;
        const avgPerRow = matrix.length > 0 ? grandTotal / matrix.length : 0;

        kpiContainer.innerHTML = `
            <div class="pivot-kpi-card">
                <div class="pkpi-label">💰 Gasto Total</div>
                <div class="pkpi-value">${fmt(grandTotal)}</div>
                <div class="pkpi-sub">${data.length} registros KOB1</div>
            </div>
            <div class="pivot-kpi-card">
                <div class="pkpi-label">🔥 Mayor Concentración</div>
                <div class="pkpi-value" title="${topRow ? topRow.row : ''}" style="font-size:1rem; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${topRow ? topRow.row : '—'}</div>
                <div class="pkpi-sub">${fmt(topRowSum)} (${topRowPct}% del total)</div>
            </div>
            <div class="pivot-kpi-card">
                <div class="pkpi-label">📊 Columnas Activas</div>
                <div class="pkpi-value">${nonZeroCols} / ${cols.length}</div>
                <div class="pkpi-sub">con gasto registrado</div>
            </div>
            <div class="pivot-kpi-card">
                <div class="pkpi-label">📐 Promedio por Fila</div>
                <div class="pkpi-value">${fmt(avgPerRow)}</div>
                <div class="pkpi-sub">sobre ${rows.length} ${rowLabel}(s)</div>
            </div>
        `;
    }

    // Totals bar
    const totalsBar = document.getElementById('pivot-totals-bar');
    if (totalsBar) {
        const top3 = cols
            .map(c => ({ col: c, val: colTotals[c] }))
            .filter(x => x.val > 0)
            .sort((a, b) => b.val - a.val)
            .slice(0, 5);
        totalsBar.innerHTML = top3.map(x =>
            `<div style="display:flex; flex-direction:column; gap:2px;">
                <span style="font-size:0.7rem; color:var(--text-secondary); font-weight:600; text-transform:uppercase;">${x.col}</span>
                <span style="font-size:0.88rem; font-weight:700; color:var(--brand-red);">${fmt(x.val)}</span>
            </div>`
        ).join('<div style="width:1px; background:rgba(0,0,0,0.08);"></div>');
    }
}

/**
 * Auto-detecta los campos de valor y período reales en los datos KOB1.
 * El grid SAP puede usar WTGBTR, WKG001, WKG_0, etc. según configuración.
 */
function detectKob1Fields(data) {
    if (!data || data.length === 0) return { valueField: 'WTGBTR', periodField: 'PERIO' };
    
    // Scan up to 500 records to find fields with actual data (more robust for sparse data)
    const sample = data.slice(0, 500);
    const allKeys = Object.keys(data[0] || {});

    // Candidatos de valor (en orden de prioridad)
    // Priorizamos Valor/mon.inf. (Total) según lo solicitado
    const valueCandidates = ['Valor/mon.inf.', 'WRGBTR', 'WTGBTR', 'WKG001', 'WKG_0', 'MBGBTR',
                             'Val.f/mon.so.CO', 'Valor var./mon.soc.CO',
                             'VALOR TOTAL MTTO', 'VALOR MANO DE OBRA',
                             'VALOR MONEDA CO', 'Valor moneda CO', 'Val/MonS-C', 'COST_REAL'];
    let valueField = 'WTGBTR';
    
    // 1. Try candidates
    for (const f of valueCandidates) {
        if (sample.some(r => {
            const v = (r[f] || '').toString().trim();
            return v && v !== '0' && v !== '0,00' && v !== '0.00';
        })) {
            valueField = f;
            break;
        }
    }
    
    // 2. If no candidate found, look for any field that looks like a number
    if (valueField === 'WTGBTR' && !allKeys.includes('WTGBTR')) {
        for (const k of allKeys) {
            if (k.includes('VALOR') || k.includes('COST') || k.includes('WKG')) {
                valueField = k;
                break;
            }
        }
    }

    // Candidatos de período/columna
    const periodCandidates = ['PERIO', 'BUDAT', 'BLDAT', 'GJAHR', 'RBDAT', 'BKDAT', 'FECHA'];
    let periodField = 'PERIO';
    for (const f of periodCandidates) {
        if (sample.some(r => (r[f] || '').toString().trim() !== '')) {
            periodField = f;
            break;
        }
    }
    
    if (periodField === 'PERIO' && !allKeys.includes('PERIO')) {
        if (allKeys.includes('BUDAT')) periodField = 'BUDAT';
        else if (allKeys.includes('BLDAT')) periodField = 'BLDAT';
    }

    console.log(`[KOB1-PIVOT] Fields detected: Value='${valueField}', Period='${periodField}'`);
    return { valueField, periodField };
}

/**
 * Inicializa el motor de pivote con nuevos datos.
 */
function initKob1Pivot(data) {
    _pivotData = data || [];

    // Auto-detectar campos reales del grid KOB1
    const { valueField, periodField } = detectKob1Fields(_pivotData);

    // Actualizar los selects con los campos detectados
    const valSel = document.getElementById('pivot-value-dim');
    if (valSel) {
        // Añadir opción dinámica si el campo no está en la lista
        if (!valSel.querySelector(`option[value="${valueField}"]`)) {
            const opt = document.createElement('option');
            opt.value = valueField;
            opt.textContent = (columnMapping && columnMapping[valueField]) || valueField;
            valSel.insertBefore(opt, valSel.firstChild);
        }
        valSel.value = valueField;
    }
    const colSel = document.getElementById('pivot-col-dim');
    if (colSel) {
        if (!colSel.querySelector(`option[value="${periodField}"]`)) {
            const opt = document.createElement('option');
            opt.value = periodField;
            opt.textContent = (columnMapping && columnMapping[periodField]) || periodField;
            colSel.insertBefore(opt, colSel.firstChild);
        }
        colSel.value = periodField;
    }

    // Persistir campos detectados en switchPivotView
    window._kob1ValueField  = valueField;
    window._kob1PeriodField = periodField;

    // Poblar el segmentador vertical estilo Excel
    populatePivotSlicer(_pivotData);

    // Mostrar panel
    const panel = document.getElementById('kob1-pivot-panel');
    if (panel) panel.style.display = 'block';
    // Activar vista predeterminada
    switchPivotView(_pivotCurrentView);
}

/**
 * Llena el segmentador vertical (slicer) con las cuentas únicas.
 */
function populatePivotSlicer(data) {
    const slicerList = document.getElementById('pivot-slicer-list');
    if (!slicerList) return;

    // Obtener cuentas únicas y ordenarlas
    const accounts = [...new Set(data.map(r => (r.CEL_KTXT || "").toString()))]
        .filter(a => a.trim() !== "")
        .sort();

    slicerList.innerHTML = "";
    accounts.forEach(acc => {
        const isActive = pivotSelectedAccounts.has(acc);
        const item = document.createElement('div');
        item.className = `pivot-slicer-item ${isActive ? 'active' : ''}`;
        
        item.innerHTML = `
            <div class="pivot-slicer-checkbox">
                ${isActive ? '<i class="bx bx-check" style="font-size: 10px; color: #fff;"></i>' : ''}
            </div>
            <span style="flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${acc}</span>
        `;

        item.onclick = (e) => {
            if (pivotSelectedAccounts.has(acc)) {
                pivotSelectedAccounts.delete(acc);
            } else {
                pivotSelectedAccounts.add(acc);
            }
            populatePivotSlicer(data);
            renderPivotTable();
        };

        slicerList.appendChild(item);
    });
}

function clearPivotSlicer() {
    pivotSelectedAccounts.clear();
    populatePivotSlicer(_pivotData);
    renderPivotTable();
}

/**
 * Exporta la tabla dinámica visible a CSV.
 */
function exportPivotCSV() {
    const table = document.getElementById('pivot-table');
    if (!table) return;
    const rows = table.querySelectorAll('tr');
    let csv = '';
    rows.forEach(tr => {
        const cells = tr.querySelectorAll('th, td');
        csv += [...cells].map(c => `"${c.textContent.trim().replace(/"/g, '""')}"`).join(',') + '\n';
    });
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `KOB1_Pivote_${new Date().toLocaleDateString('es-CO').replace(/\//g,'_')}.csv`;
    link.click();
}
/**
 * Parser robusto para montos SAP (Formatos: 1.234,56 | 1,234.56 | 1.234 | 1,234-)
 */
function parseSAPNumber(raw) {
    if (!raw) return 0;
    let s = raw.toString().trim().replace(/[$$\s]/g, '');
    if (!s || s === '-' || s === '.') return 0;

    // Manejar signo negativo al final (contabilidad SAP)
    let isNegative = false;
    if (s.endsWith('-')) {
        isNegative = true;
        s = s.substring(0, s.length - 1);
    } else if (s.startsWith('-')) {
        isNegative = true;
        s = s.substring(1);
    }

    // Heurística de separadores
    const hasComma = s.includes(',');
    const hasDot = s.includes('.');

    if (hasComma && hasDot) {
        // Formato mixto: 1.234,56 o 1,234.56
        if (s.lastIndexOf(',') > s.lastIndexOf('.')) {
            // Caso 1.234,56 -> Punto es miles, Coma es decimal
            s = s.replace(/\./g, '').replace(',', '.');
        } else {
            // Caso 1,234.56 -> Coma es miles, Punto es decimal
            s = s.replace(/,/g, '');
        }
    } else if (hasComma) {
        // Solo coma: puede ser 1,234 (miles) o 1,23 (decimal)
        const parts = s.split(',');
        if (parts[parts.length - 1].length === 3 && parts.length > 1) {
            // Probablemente miles (ej. 1,234)
            s = s.replace(/,/g, '');
        } else {
            // Probablemente decimal (ej. 1,23)
            s = s.replace(',', '.');
        }
    } else if (hasDot) {
        // Solo punto: puede ser 1.234 (miles) o 1.23 (decimal)
        const parts = s.split('.');
        // CRÍTICO: En Tequendama/Colombia, 1.234 es mil docientos treinta y cuatro.
        // Si hay 3 dígitos tras el punto, asumimos MILES.
        if (parts[parts.length - 1].length === 3 && parts.length > 1) {
            s = s.replace(/\./g, '');
        } else {
            // Si hay 2 dígitos o menos, o más de 3, asumimos decimal o error
            // (a menos que haya múltiples puntos, lo cual se maneja arriba)
            if (parts.length > 2) {
                s = s.replace(/\./g, '');
            } else {
                // Un solo punto con 2 decimales -> decimal
            }
        }
    }

    let val = parseFloat(s) || 0;
    return isNegative ? -val : val;
}


/**
 * Gestión del Presupuesto 2026
 */
function openBudgetUploadModal() {
    const modal = document.getElementById('modal-budget-upload');
    if (modal) modal.style.display = 'flex';
}

function closeBudgetUploadModal() {
    const modal = document.getElementById('modal-budget-upload');
    if (modal) modal.style.display = 'none';
}

function processBudgetUpload() {
    const area = document.getElementById('budget-paste-area');
    const text = area.value.trim();
    if (!text) {
        showToast("Error: No hay datos para procesar", "error");
        return;
    }

    try {
        const rows = text.split('\n');
        const budget = {};
        
        rows.forEach((row, index) => {
            if (index === 0) return; // Saltar encabezado
            const cols = row.split('\t');
            if (cols.length < 2) return;

            const ceco = cols[0].trim();
            const proceso = cols[1].trim();
            if (!proceso || proceso === "Total general") return;

            budget[proceso] = {};
            
            // Pares de columnas por mes (Mat | MO)
            for (let i = 0; i < 12; i++) {
                const monthName = monthNames[i];
                const matIdx = 2 + (i * 2);
                const moIdx = 3 + (i * 2);
                const matVal = parseSAPNumber(cols[matIdx] || "0");
                const moVal = parseSAPNumber(cols[moIdx] || "0");
                budget[proceso][monthName] = { mat: matVal, mo: moVal, total: matVal + moVal };
            }
        });

        sap_budget_2026 = budget;
        localStorage.setItem('sap_budget_2026', JSON.stringify(budget));
        
        // --- RESPALDO EN SERVIDOR ---
        syncBudgetWithServer(budget);
        
        showToast(`Presupuesto de ${Object.keys(budget).length} procesos cargado correctamente`, "success");
        closeBudgetUploadModal();
        if (_pivotCurrentView === 'presupuesto') renderBudgetComparisonTable(_pivotData);
    } catch (e) {
        console.error("Error parseando presupuesto:", e);
        showToast("Error al procesar el formato del presupuesto. Verifica que sea una tabla de Excel.", "error");
    }
}

/**
 * Renderiza la comparativa de Presupuesto vs Ejecución con detalle de Mat y MO
 */
function renderBudgetComparisonTable(data) {
    const wrapper = document.getElementById('kob1-budget-table-wrapper');
    const kpiRow = document.getElementById('budget-kpi-row');
    if (!wrapper) return;

    if (!data || data.length === 0) {
        wrapper.innerHTML = '<div style="padding:40px; text-align:center; color:var(--text-secondary);">Carga datos de KOB1 para ver la comparativa.</div>';
        return;
    }

    // 1. Detectar periodos presentes en los datos
    const periods = [...new Set(data.map(r => parseInt(r.PERIO || r['PERIODO'] || 0)))].filter(p => p > 0);
    const monthsToSum = periods.map(p => monthNames[p-1]).filter(m => !!m);
    
    if (monthsToSum.length === 0) {
        wrapper.innerHTML = '<div style="padding:40px; text-align:center; color:var(--text-secondary);">No se detectó el período (Mes) en los datos KOB1.</div>';
        return;
    }

    // 2. Agrupar ejecución real por Receptor (Detalle Mat y MO)
    const execution = {}; 
    data.forEach(item => {
        const orderNum = (item['AUFNR'] || item['ORDEN'] || 'Sin Orden').toString();
        const mapping = orderReceptorMap[orderNum];
        const receptorName = (mapping && typeof mapping === 'object') ? mapping.name : (mapping || 'Sin Sincronizar (KO88)');
        let receptorId = (mapping && typeof mapping === 'object') ? mapping.id : '';
        
        // Fallback por nombre si el ID está vacío
        if (!receptorId && receptorNameToIdMap[receptorName]) {
            receptorId = receptorNameToIdMap[receptorName];
        }
        
        if (!execution[receptorName]) execution[receptorName] = { mat: 0, mo: 0, total: 0, id: receptorId };
        
        // Detección robusta de campos Mat vs MO
        const moVal = parseSAPNumber(item['WKFBTR'] || item['WTGBTR'] || item['Val.f/mon.so.CO'] || '0');
        const matVal = parseSAPNumber(item['WKVBTR'] || item['Valor var./mon.soc.CO'] || '0');
        const totalVal = parseSAPNumber(item['WRGBTR'] || item['Valor/mon.inf.'] || '0');

        execution[receptorName].mo += moVal;
        execution[receptorName].mat += matVal;
        execution[receptorName].total += totalVal;
    });

    // 3. Cruzar con Presupuesto (Detalle Mat y MO) - INCLUSIÓN TOTAL
    const budgetProcesses = Object.keys(sap_budget_2026);
    const sapReceptors = Object.keys(execution);
    
    const results = [];
    const usedBudgetProcesses = new Set();
    const usedSapReceptors = new Set();

    // Primero: Match de Receptores SAP hacia Presupuesto
    sapReceptors.forEach(rec => {
        let budgetMatchKey = budgetProcesses.find(p => p === rec);
        if (!budgetMatchKey) {
            budgetMatchKey = budgetProcesses.find(p => p.toLowerCase().includes(rec.toLowerCase()) || rec.toLowerCase().includes(p.toLowerCase()));
        }

        let pptoMat = 0, pptoMO = 0;
        if (budgetMatchKey) {
            monthsToSum.forEach(m => {
                pptoMat += (sap_budget_2026[budgetMatchKey][m]?.mat || 0);
                pptoMO += (sap_budget_2026[budgetMatchKey][m]?.mo || 0);
            });
            usedBudgetProcesses.add(budgetMatchKey);
        }

        const realMat = execution[rec].mat;
        const realMO = execution[rec].mo;
        const realTotal = execution[rec].total;
        const pptoTotal = pptoMat + pptoMO;

        const recId = execution[rec].id || receptorNameToIdMap[rec] || '';
        results.push({
            name: rec,
            id: recId,
            mat: { ppto: pptoMat, real: realMat, diff: realMat - pptoMat },
            mo: { ppto: pptoMO, real: realMO, diff: realMO - pptoMO },
            total: { ppto: pptoTotal, real: realTotal, diff: realTotal - pptoTotal, percent: pptoTotal > 0 ? (realTotal / pptoTotal) * 100 : 0 }
        });
        usedSapReceptors.add(rec);
    });

    // Segundo: Agregar procesos presupuestados que NO tuvieron ejecución
    budgetProcesses.forEach(pKey => {
        if (!usedBudgetProcesses.has(pKey)) {
            let pptoMat = 0, pptoMO = 0;
            monthsToSum.forEach(m => {
                pptoMat += (sap_budget_2026[pKey][m]?.mat || 0);
                pptoMO += (sap_budget_2026[pKey][m]?.mo || 0);
            });

            if (pptoMat > 0 || pptoMO > 0) {
                results.push({
                    name: pKey,
                    mat: { ppto: pptoMat, real: 0, diff: -pptoMat },
                    mo: { ppto: pptoMO, real: 0, diff: -pptoMO },
                    total: { ppto: pptoMat + pptoMO, real: 0, diff: -(pptoMat + pptoMO), percent: 0 }
                });
            }
        }
    });

    // Recalcular Totales Generales para KPIs
    let grandPptoTotal = 0, grandRealTotal = 0;
    results.forEach(r => {
        grandPptoTotal += r.total.ppto;
        grandRealTotal += r.total.real;
    });


    results.sort((a, b) => b.total.diff - a.total.diff);
    window._lastBudgetResults = results; // Guardar para el informe ejecutivo
    window._lastMonthsAnalyzed = monthsToSum;

    const fmt = (n) => formatNumber(n, true);
    if (kpiRow) {
        const totalDiff = grandRealTotal - grandPptoTotal;
        const totalPct = grandPptoTotal > 0 ? (grandRealTotal / grandPptoTotal) * 100 : 0;
        const diffColor = totalDiff > 0 ? '#f43f5e' : '#10b981';

        kpiRow.innerHTML = `
            <div class="summary-badge budget-kpi-card">
                <span class="kpi-label">Ppto Período (${monthsToSum.join(', ')})</span>
                <b class="kpi-value">${fmt(grandPptoTotal)}</b>
            </div>
            <div class="summary-badge budget-kpi-card">
                <span class="kpi-label">Ejecución Real</span>
                <b class="kpi-value">${fmt(grandRealTotal)}</b>
            </div>
            <div class="summary-badge budget-kpi-card" style="border-bottom:3px solid ${diffColor}">
                <span class="kpi-label">Desviación Neta</span>
                <b class="kpi-value" style="color:${diffColor}">${totalDiff > 0 ? '+' : ''}${fmt(totalDiff)}</b>
            </div>
            <div class="summary-badge budget-kpi-card">
                <span class="kpi-label">% Cumplimiento</span>
                <b class="kpi-value">${totalPct.toFixed(1)}%</b>
            </div>
        `;
    }

    let html = `
        <table class="premium-budget-table">
            <thead>
                <tr class="main-group-header">
                    <th rowspan="2" class="sticky-col">RECEPTOR DE GASTO</th>
                    <th colspan="3" class="mat-group">MATERIALES Y SERVICIOS</th>
                    <th colspan="3" class="mo-group">MANO DE OBRA (MO)</th>
                    <th colspan="4" class="total-group">CONSOLIDADO GENERAL</th>
                </tr>
                <tr class="sub-headers">
                    <th>PPTO</th> <th>REAL</th> <th class="var-col">VAR</th>
                    <th>PPTO</th> <th>REAL</th> <th class="var-col">VAR</th>
                    <th>PPTO TOTAL</th> <th>REAL TOTAL</th> <th>VAR NETA</th> <th>%</th>
                </tr>
            </thead>
            <tbody>
    `;

    results.forEach(res => {
        const totalDiff = res.total.diff;
        const statusColor = totalDiff > 0 ? '#f43f5e' : '#10b981';
        const progressWidth = Math.min(res.total.percent, 100);
        const rowOpacity = res.total.real === 0 ? 'opacity: 0.7;' : '';

        html += `
            <tr style="${rowOpacity}">
                <td class="sticky-col process-name">
                    <div style="display: flex; flex-direction: column; line-height: 1.2;">
                        <span style="font-weight: 700; color: #fff; white-space: normal;">${res.name}</span>
                        <span style="font-size: 0.65rem; color: var(--brand-red); opacity: 0.8; font-family: monospace; margin-top: 2px;">${res.id || 'ID NO SINCRONIZADO'}</span>
                    </div>
                </td>
                
                <td class="num-val">${fmt(res.mat.ppto)}</td>
                <td class="num-val">${fmt(res.mat.real)}</td>
                <td class="num-val var-val" style="color:${res.mat.diff > 0 ? '#fb7185' : '#34d399'}">${res.mat.diff > 0 ? '+' : ''}${fmt(res.mat.diff)}</td>
                
                <td class="num-val">${fmt(res.mo.ppto)}</td>
                <td class="num-val">${fmt(res.mo.real)}</td>
                <td class="num-val var-val" style="color:${res.mo.diff > 0 ? '#fb7185' : '#34d399'}">${res.mo.diff > 0 ? '+' : ''}${fmt(res.mo.diff)}</td>
                
                <td class="num-val total-ppto-cell">${fmt(res.total.ppto)}</td>
                <td class="num-val total-real-cell">${fmt(res.total.real)}</td>
                <td class="num-val total-var-cell" style="color:${statusColor}; font-weight:800;">${totalDiff > 0 ? '+' : ''}${fmt(totalDiff)}</td>
                
                <td class="pct-cell">
                    <div class="mini-progress-container">
                        <div class="mini-progress-bar" style="width:${progressWidth}%; background:${statusColor}"></div>
                        <span class="pct-text">${res.total.percent.toFixed(0)}%</span>
                    </div>
                </td>
            </tr>
        `;
    });

    html += '</tbody></table>';
    wrapper.innerHTML = html;
}


/**
 * Genera un informe ejecutivo de alto impacto y abre el diálogo de impresión (PDF)
 */
let reportCharts = {}; // Para destruir graficas previas si existen

async function generateExecutiveReport() {
    clearAllPrintContainers();

    const results = window._lastBudgetResults;
    const months = window._lastMonthsAnalyzed || ['Total 2026'];
    
    if (!results || results.length === 0) {
        showToast("Primero carga datos en 'Ppto vs Ejec'", "warning");
        return;
    }

    const container = document.getElementById('unified-report-print');
    container.innerHTML = '';
    container.style.display = 'block';
    container.classList.add('active-print', 'report-container-active', 'landscape-context');
    document.body.classList.add('printing-dashboard', 'landscape-context');
    
    // Forzar el scroll al inicio para evitar páginas en blanco al capturar
    window.scrollTo(0, 0);

    // Cálculos globales
    let totalPpto = 0, totalReal = 0, totalMat = 0, totalMO = 0;
    results.forEach(r => {
        totalPpto += r.total.ppto; totalReal += r.total.real;
        totalMat += r.mat.real; totalMO += r.mo.real;
    });
    
    const fmt = (n) => formatNumber(n, true);
    const diff = totalReal - totalPpto;
    const pct = totalPpto > 0 ? (totalReal / totalPpto) * 100 : 0;

    // Paginación lógica (ULTRA AJUSTADA PARA LANDSCAPE)
    const rowsPerPage = [];
    let currentRows = [];
    let weight = 0;
    const maxWeightFirst = 2.6; // Valor ultra conservador por gráficas
    const maxWeightNext = 6.0;  // Valor ultra conservador por pie de página

    results.forEach((row, idx) => {
        const rowWeight = 0.5; 
        const limit = (rowsPerPage.length === 0) ? maxWeightFirst : maxWeightNext;
        
        if (weight + rowWeight > limit) {
            rowsPerPage.push(currentRows);
            currentRows = [];
            weight = 0;
        }
        currentRows.push(row);
        weight += rowWeight;
    });
    if (currentRows.length > 0) rowsPerPage.push(currentRows);

    const totalPages = rowsPerPage.length;

    rowsPerPage.forEach((pageRows, index) => {
        const p = index + 1;
        const pageEl = document.createElement('div');
        pageEl.className = 'report-page-landscape';
        
        // 1. Cabecera Corporativa Refinada (FIEL AL ESTÁNDAR)
        let headerHtml = `
            <div class="report-sidebar-red"></div>
            <table class="corporate-header-table" style="margin-bottom: 15px;">
                <tr>
                    <td colspan="2" style="width: 50%;">PROCESO GESTIÓN DE MANTENIMIENTO</td>
                    <td style="width: 25%;">APOYO</td>
                    <td rowspan="3" style="width: 25%; text-align: center; vertical-align: middle; padding: 10px;">
                        <div class="report-logo-dashboard" style="display: flex; align-items: center; justify-content: center; gap: 8px;">
                            <div class="tequendama-logo-elite" style="transform: scale(0.55);">
                                <div class="block block-l"></div><div class="block block-r"></div>
                            </div>
                            <div style="text-align: left; line-height: 1;">
                                <b style="font-size: 0.95rem; color: #000;">TEQUENDAMA</b><br>
                                <small style="font-size: 0.55rem; color: #64748b; font-weight: 400; text-transform: none;">juntos construimos una Colombia mejor</small>
                            </div>
                        </div>
                    </td>
                </tr>
                <tr>
                    <td colspan="2" style="font-size: 0.85rem;">INFORME EJECUTIVO DE COSTOS (KOB1)</td>
                    <td>CÓDIGO: RP-CO-01</td>
                </tr>
                <tr>
                    <td style="width: 25%;">FECHA: ${new Date().toLocaleDateString('es-CO')}</td>
                    <td style="width: 25%;">VERSIÓN: 16.2.3</td>
                    <td>PÁGINA ${p} DE ${totalPages}</td>
                </tr>
            </table>
        `;

        // 2. Resumen Ejecutivo (Solo página 1)
        let summaryHtml = '';
        if (p === 1) {
            summaryHtml = `
                <div style="background: #f8fafc; border-radius: 8px; padding: 12px; margin-bottom: 8px; border: 1px solid #e2e8f0; display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px;">
                    <div style="text-align:center;"><small style="font-size:0.55rem; font-weight:700; color:#64748b; text-transform:uppercase;">Presupuesto</small><br><b style="font-size:1.1rem;">${fmt(totalPpto)}</b></div>
                    <div style="text-align:center;"><small style="font-size:0.55rem; font-weight:700; color:#64748b; text-transform:uppercase;">Ejecución Real</small><br><b style="font-size:1.1rem; color:#0f172a;">${fmt(totalReal)}</b></div>
                    <div style="text-align:center;"><small style="font-size:0.55rem; font-weight:700; color:#64748b; text-transform:uppercase;">Variación</small><br><b style="font-size:1.1rem; color:${diff > 0 ? '#ef4444' : '#10b981'};">${diff > 0 ? '+' : ''}${fmt(diff)}</b></div>
                    <div style="text-align:center;"><small style="font-size:0.55rem; font-weight:700; color:#64748b; text-transform:uppercase;">Cumplimiento</small><br><b style="font-size:1.1rem;">${pct.toFixed(1)}%</b></div>
                </div>

                <div style="display: flex; gap: 12px; margin-bottom: 8px;">
                    <div style="flex: 1.4; background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px;">
                        <h4 style="font-size: 0.65rem; margin-bottom: 8px; color:#1e293b; font-weight:800; border-bottom: 1px solid #f1f5f9; padding-bottom:4px;">DISTRIBUCIÓN POR PROCESO (TOP DESVIACIÓN)</h4>
                        <div style="height: 220px;"><canvas id="reportChartExecution"></canvas></div>
                    </div>
                    <div style="flex: 1; background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px;">
                        <h4 style="font-size: 0.65rem; margin-bottom: 8px; color:#1e293b; font-weight:800; border-bottom: 1px solid #f1f5f9; padding-bottom:4px;">MIX MATERIALES VS MO</h4>
                        <div style="height: 220px;"><canvas id="reportChartMatMo"></canvas></div>
                    </div>
                </div>

                <div style="background: #f1f5f9; border-left: 4px solid #ef3340; padding: 10px 15px; border-radius: 4px; margin-bottom: 10px; font-size: 0.72rem; color: #334155; line-height:1.4;">
                    <b style="color:#b91c1c;">OBSERVACIÓN FINANCIERA:</b> Al cierre del período analizado (${months.join('-')}), se registra un nivel de cumplimiento del ${pct.toFixed(1)}%. 
                    El proceso "${results[0].name}" presenta la mayor desviación nominal con ${fmt(results[0].total.diff)}.
                </div>
            `;
        }

        // 3. Tabla de Detalle (VERSIÓN LANDSCAPE - FULL COLUMNAS)
        let tableHtml = `
            <table class="backlog-table-premium" style="font-size: 0.65rem; width:100%; border-collapse:collapse;">
                <thead>
                    <tr style="background:#0f172a; color:white;">
                        <th rowspan="2" style="padding: 6px 10px; border:1px solid #475569;">RECEPTOR DE GASTO</th>
                        <th colspan="3" style="text-align:center; border:1px solid #475569; background:#1e293b;">MATERIALES Y SERVICIOS</th>
                        <th colspan="3" style="text-align:center; border:1px solid #475569; background:#312e81;">MANO DE OBRA (MO)</th>
                        <th colspan="4" style="text-align:center; border:1px solid #475569; background:#431407;">CONSOLIDADO GENERAL</th>
                    </tr>
                    <tr style="background:#1e293b; color:#cbd5e1; font-size:0.55rem;">
                        <th style="border:1px solid #475569;">PPTO</th><th style="border:1px solid #475569;">REAL</th><th style="border:1px solid #475569;">VAR</th>
                        <th style="border:1px solid #475569; background:#312e81;">PPTO</th><th style="border:1px solid #475569; background:#312e81;">REAL</th><th style="border:1px solid #475569; background:#312e81;">VAR</th>
                        <th style="border:1px solid #475569; background:#431407;">PPTO</th><th style="border:1px solid #475569; background:#431407;">REAL</th><th style="border:1px solid #475569; background:#431407;">VAR NETA</th><th style="border:1px solid #475569; background:#431407;">%</th>
                    </tr>
                </thead>
                <tbody>
                    ${pageRows.map(r => `
                        <tr>
                            <td style="font-weight:700; color:#1e293b; border:1px solid #e2e8f0; line-height:1.1;">
                                ${r.name} <br><small style="color:#64748b; font-weight:400; font-size:0.55rem;">${r.id || '---'}</small>
                            </td>
                            <td style="text-align:right; border:1px solid #e2e8f0;">${fmt(r.mat.ppto)}</td>
                            <td style="text-align:right; border:1px solid #e2e8f0;">${fmt(r.mat.real)}</td>
                            <td style="text-align:right; border:1px solid #e2e8f0; color:${r.mat.diff > 0 ? '#ef4444' : '#10b981'}">${fmt(r.mat.diff)}</td>
                            
                            <td style="text-align:right; border:1px solid #e2e8f0; background:#f8fafc;">${fmt(r.mo.ppto)}</td>
                            <td style="text-align:right; border:1px solid #e2e8f0; background:#f8fafc;">${fmt(r.mo.real)}</td>
                            <td style="text-align:right; border:1px solid #e2e8f0; background:#f8fafc; color:${r.mo.diff > 0 ? '#ef4444' : '#10b981'}">${fmt(r.mo.diff)}</td>
                            
                            <td style="text-align:right; border:1px solid #e2e8f0; font-weight:700; background:#fff7ed;">${fmt(r.total.ppto)}</td>
                            <td style="text-align:right; border:1px solid #e2e8f0; font-weight:700; background:#fff7ed;">${fmt(r.total.real)}</td>
                            <td style="text-align:right; border:1px solid #e2e8f0; font-weight:800; background:#fff7ed; color:${r.total.diff > 0 ? '#ef4444' : '#10b981'}">${r.total.diff > 0 ? '+' : ''}${fmt(r.total.diff)}</td>
                            <td style="text-align:center; border:1px solid #e2e8f0; font-weight:700; background:#fff7ed;">${r.total.percent.toFixed(0)}%</td>
                        </tr>
                    `).join('')}
                </tbody>
            </table>
        `;

        // 4. Firmas y Pie (Solo última página)
        let footerHtml = `
            <div class="report-footer-premium">
                <div class="footer-content-box">
                    <div class="footer-item"><i class='bx bx-phone'></i> 601 747 0301 - #823</div>
                    <div class="footer-item"><i class='bx bx-map-pin'></i> Oficinas Administrativas Carrera 11 # 75 – 19 | Bogotá D.C.</div>
                    <div class="footer-item"><i class='bx bx-buildings'></i> Planta de Producción Finca La maría | Suesca</div>
                    <div class="footer-item"><i class='bx bx-globe'></i> www.cementostequendama.com</div>
                </div>
            </div>
        `;

        let signatureHtml = '';
        if (p === totalPages) {
            signatureHtml = `
                <div style="margin-top: 40px; display: flex; justify-content: space-around; text-align: center; font-size: 0.7rem; color: #64748b;">
                    <div style="width: 200px; border-top: 1px solid #cbd5e1; padding-top: 10px;">Responsable de Costos</div>
                    <div style="width: 200px; border-top: 1px solid #cbd5e1; padding-top: 10px;">Dirección de Mantenimiento</div>
                </div>
            `;
        }

        pageEl.innerHTML = headerHtml + summaryHtml + tableHtml + signatureHtml + footerHtml;
        container.appendChild(pageEl);
    });

    // Renderizar gráficas en la primera página
    setTimeout(() => {
        const top5 = results.slice(0, 8);
        const ctxExec = document.getElementById('reportChartExecution');
        if (ctxExec) {
            new Chart(ctxExec.getContext('2d'), {
                type: 'bar',
                data: {
                    labels: top5.map(r => r.name.substring(0, 18)),
                    datasets: [
                        { label: 'Ppto', data: top5.map(r => r.total.ppto), backgroundColor: '#cbd5e1', borderRadius: 4 },
                        { label: 'Real', data: top5.map(r => r.total.real), backgroundColor: '#ef3340', borderRadius: 4 }
                    ]
                },
                options: { 
                    animation: false, 
                    indexAxis: 'y', 
                    responsive: true, 
                    maintainAspectRatio: false,
                    plugins: { legend: { display: false }, datalabels: { display: false } },
                    scales: { x: { display: false }, y: { grid: { display: false } } }
                }
            });
        }

        const ctxMatMo = document.getElementById('reportChartMatMo');
        if (ctxMatMo) {
            new Chart(ctxMatMo.getContext('2d'), {
                type: 'doughnut',
                data: {
                    labels: ['Materiales', 'Mano de Obra'],
                    datasets: [{ data: [totalMat, totalMO], backgroundColor: ['#0ea5e9', '#ef4444'], borderWeight: 0 }]
                },
                options: { 
                    animation: false, 
                    responsive: true, 
                    maintainAspectRatio: false,
                    plugins: { legend: { position: 'bottom', labels: { boxWidth: 10, font: { size: 9 } } } }
                }
            });
        }

        // 5. Lanzar Impresión con Título Dinámico
        const reportName = `Reporte_Ejecutivo_KOB1_${new Date().toISOString().split('T')[0]}`;
        document.title = reportName;
        
        setTimeout(() => {
            window.print();
            setTimeout(() => { 
                document.title = dashboardOriginalTitle;
                clearAllPrintContainers(); 
            }, 1500);
        }, 1500);
    }, 500);
}


// ============================================================
// REPORTE DE BACKLOG POR GRUPO DE PLANIFICACIÓN (PLANEADORES)
// ============================================================

/**
 * GENERACIÓN DE REPORTE DE BACKLOG (VERSIÓN PAGINADA PRO)
 */
async function generateBacklogReport() {
    // Limpieza total antes de generar
    clearAllPrintContainers();
    
    // Forzar orientación vertical desde el inicio
    

    // 1. Validaciones
    if (currentView !== 'avisos') {
        showToast("Por favor, selecciona primero el módulo de 'Avisos'.", "warning");
        return;
    }
    const data = lastFilteredData.length > 0 ? lastFilteredData : globalData;
    const backlog = data.filter(item => {
        const ot = String(item.AUFNR || item['ORDEN'] || "").trim();
        return ot === "" || ot === "0" || ot === "000000000000";
    });
    if (backlog.length === 0) {
        showToast("No se detectó Backlog.", "success");
        return;
    }

    const container = document.getElementById('unified-report-print');
    container.innerHTML = '';
    container.classList.add('active-print', 'portrait-context'); // Marcar para visibilidad y orientación vertical
    container.style.display = 'block';

    const dateStr = new Date().toLocaleDateString('es-CO');
    
    // Agrupar con mayor tolerancia a nombres de columnas
    const groups = {};
    backlog.forEach(item => {
        const group = String(item.INGRP || item.INGENIERO || item.PLANEADOR || item['Grupo Planificación'] || item['ING.RESPONSABLE'] || "Sin Asignar").trim();
        if (!groups[group]) groups[group] = [];
        groups[group].push(item);
    });

    // Lista plana de filas con "PESO" para cálculo de espacio
    const allRows = [];
    Object.keys(groups).sort().forEach(groupName => {
        // Un encabezado de especialidad pesa como 2.5 filas normales
        allRows.push({ type: 'header', name: groupName, count: groups[groupName].length, weight: 2.5 });
        groups[groupName].forEach(row => {
            // Una fila normal pesa 1 unidad
            allRows.push({ type: 'data', content: row, weight: 1 });
        });
    });

    if (allRows.length === 0) {
        showToast("No se pudo procesar la información del backlog.", "error");
        return;
    }

    // Algoritmo de distribución por peso
    const pages = [];
    let currentPageRows = [];
    let currentWeight = 0;
    const maxWeightFirst = 4.5; // Reducido para asegurar espacio para gráfica
    const maxWeightNext = 11.5; // Reducido para mayor margen de seguridad

    allRows.forEach(row => {
        const maxWeight = (pages.length === 0) ? maxWeightFirst : maxWeightNext;
        if (currentWeight + row.weight > maxWeight && currentPageRows.length > 0) {
            pages.push(currentPageRows);
            currentPageRows = [];
            currentWeight = 0;
        }
        currentPageRows.push(row);
        currentWeight += row.weight;
    });
    if (currentPageRows.length > 0) pages.push(currentPageRows);

    const totalPages = pages.length;

    pages.forEach((pageRows, index) => {
        const p = index + 1;
        const pageDiv = document.createElement('div');
        pageDiv.className = 'report-page';
        pageDiv.innerHTML = `
            <div class="report-sidebar-red"></div>
            <table class="corporate-header-table">
                <tr>
                    <td colspan="2" class="header-title-main">PROCESO GESTIÓN DE MANTENIMIENTO</td>
                    <td style="width: 150px;">APOYO</td>
                    <td rowspan="3" class="header-logo-cell">
                        <div class="report-logo-dashboard">
                            <div class="tequendama-logo-elite" style="transform: scale(0.6);">
                                <div class="block block-l"></div><div class="block block-r"></div>
                            </div>
                            <div class="report-logo-text"><b>Tequendama</b><small>juntos construimos una Colombia mejor</small></div>
                        </div>
                    </td>
                </tr>
                <tr>
                    <td colspan="2" style="font-size: 0.9rem;">REPORTE SEGUIMIENTO BACKLOG DE AVISOS</td>
                    <td>Código: RP-MT-01</td>
                </tr>
                <tr>
                    <td>Fecha: ${dateStr}</td>
                    <td>Versión: 1.0</td>
                    <td>PÁGINA ${p} DE ${totalPages}</td>
                </tr>
            </table>
            <div class="page-content-area" id="page-content-${p}"></div>
            <div class="report-footer-premium">
                <div class="footer-content-box">
                    <div class="footer-item"><i class='bx bx-phone'></i> 601 747 0301 - #823</div>
                    <div class="footer-item"><i class='bx bx-map-pin'></i> Oficinas Administrativas Carrera 11 # 75 – 19 | Bogotá D.C.</div>
                    <div class="footer-item"><i class='bx bx-buildings'></i> Planta de Producción Finca La maría | Suesca</div>
                    <div class="footer-item"><i class='bx bx-globe'></i> www.cementostequendama.com</div>
                </div>
            </div>
        `;
        container.appendChild(pageDiv);
        const contentArea = pageDiv.querySelector(`#page-content-${p}`);

        if (p === 1) {
            const kpis = calculateBacklogKPIs(backlog);
            contentArea.innerHTML = `
                <div style="background: #f8fafc; border-radius: 12px; padding: 10px; margin-bottom: 10px; border: 1px solid #e2e8f0; display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px;">
                    <div style="text-align:center;"><small style="font-size:0.6rem; font-weight:700;">BACKLOG TOTAL</small><br><b style="font-size:1.4rem;">${kpis.total}</b></div>
                    <div style="text-align:center;"><small style="font-size:0.6rem; font-weight:700;">CRÍTICO (>30D)</small><br><b style="font-size:1.4rem; color:#ef4444;">${kpis.critico}</b></div>
                    <div style="text-align:center;"><small style="font-size:0.6rem; font-weight:700;">GRUPO CARGADO</small><br><b style="font-size:1.1rem;">${kpis.topGroup}</b></div>
                    <div style="text-align:center;"><small style="font-size:0.6rem; font-weight:700;">ANTIGÜEDAD PROM.</small><br><b style="font-size:1.4rem;">${kpis.avgAge} DÍAS</b></div>
                </div>
                <div style="margin-bottom: 10px;">
                    <h2 style="border-left: 5px solid #0f172a; padding-left: 15px; font-size: 1rem; color: #0f172a; margin-bottom: 5px;">1. Análisis por Especialidad (Backlog Crítico)</h2>
                    <div class="chart-wrapper-fixed" style="height:310px !important;"><canvas id="backlogChartGroupsPrint"></canvas></div>
                </div>
            `;
            setTimeout(() => renderBacklogChartPrint(backlog, 'backlogChartGroupsPrint'), 200);
        }
        
        appendRowsToTable(contentArea, pageRows);
    });
    
    // Aumentar el tiempo de espera para que las gráficas carguen
    const reportName = `Reporte_Backlog_${new Date().toISOString().split('T')[0]}`;
    document.title = reportName;

    setTimeout(() => { 
        window.print(); 
        setTimeout(() => { 
            document.title = dashboardOriginalTitle;
            clearAllPrintContainers();
        }, 1000);
    }, 2000);
}

function appendRowsToTable(container, rows) {
    if (rows.length === 0) return;
    let tableHtml = `<table class="backlog-table-premium"><thead><tr><th>Aviso</th><th>Fecha</th><th>Días</th><th>Equipo / Ubicación</th><th>Descripción</th><th>Prio</th></tr></thead><tbody>`;
    rows.forEach(row => {
        if (row.type === 'header') {
            tableHtml += `<tr class="specialty-header-row"><td colspan="6">📁 ESPECIALIDAD: ${row.name} (${row.count} avisos)</td></tr>`;
        } else {
            const item = row.content;
            const days = item.DIAS_ANTIGUEDAD || calculateDaysBetween(item.QMDAT || item['Fecha de aviso'], new Date());
            const isCritico = days > 30;
            tableHtml += `<tr>
                <td style="font-weight:800; width:15%;"># ${item.QMNUM || item.AVISO || 'N/A'}</td>
                <td style="width:12%;">${item.QMDAT || item['Fecha de aviso'] || ''}</td>
                <td style="text-align:center; color:${isCritico ? '#ef4444' : '#0f172a'}; font-weight:900; width:8%; font-size:1.1rem;">${days}</td>
                <td style="font-size:0.6rem; width:25%;"><b>${item.EQKTX || item['Denominación Equipo'] || ''}</b><br><small>${item.TPLNR || item['Ubicación Técnica'] || ''}</small></td>
                <td style="font-style:italic; font-size:0.6rem; width:30%; color:#1e293b;">${item.QMTXT || item['Descripción Aviso'] || ''}</td>
                <td style="text-align:center; font-weight:800; width:5%;">${item.PRIOK || ''}</td>
            </tr>`;
        }
    });
    tableHtml += `</tbody></table>`;
    container.innerHTML += tableHtml;
}

function renderBacklogChartPrint(backlog, canvasId) {
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const data = processBacklogChartData(backlog);
    new Chart(ctx, {
        type: 'bar',
        data: {
            labels: data.labels,
            datasets: [
                { label: 'Saludable', data: data.saludable, backgroundColor: '#94a3b8' },
                { label: 'Crítico', data: data.critico, backgroundColor: '#d32f2f' }
            ]
        },
        options: {
            responsive: true, maintainAspectRatio: false, animation: false,
            plugins: { 
                legend: { position: 'bottom', labels: { font: { size: 9, weight: 'bold' } } },
                datalabels: { color: '#fff', font: { weight: 'bold', size: 10 }, display: (c) => c.dataset.data[c.dataIndex] > 0 }
            },
            scales: { x: { stacked: true }, y: { stacked: true, beginAtZero: true } }
        }
    });
}

function calculateDaysBetween(dateStr, end) {
    const start = parseSAPDate(dateStr);
    if (!start) return 0;
    return Math.ceil(Math.abs(end - start) / (1000 * 60 * 60 * 24));
}

/**
 * Parsea una fecha de SAP (DD.MM.YYYY) a objeto Date de JS.
 */
function parseSAPDate(sapDate) {
    if (!sapDate) return null;
    const parts = String(sapDate).split('.');
    if (parts.length === 3) {
        // parts[0]: día, parts[1]: mes (0-indexed), parts[2]: año
        return new Date(parts[2], parts[1] - 1, parts[0]);
    }
    const standardDate = new Date(sapDate);
    return isNaN(standardDate) ? null : standardDate;
}

/**
 * Retorna el color hexadecimal según la prioridad de SAP.
 */
function getPriorityColor(prio) {
    const p = String(prio).toUpperCase();
    if (p.includes('1') || p.includes('MUY ALTA') || p.includes('URGENTE')) return '#ef4444'; // Rojo
    if (p.includes('2') || p.includes('ALTA')) return '#f59e0b'; // Naranja
    if (p.includes('3') || p.includes('MEDIA')) return '#3b82f6'; // Azul
    if (p.includes('4') || p.includes('BAJA')) return '#10b981'; // Verde
    return '#94a3b8'; // Gris
}


function calculateBacklogKPIs(backlog) {
    const now = new Date();
    let total = backlog.length;
    let critico = 0;
    let sumDays = 0;
    const groupCounts = {};

    backlog.forEach(item => {
        const days = calculateDaysBetween(item.QMDAT || item['Fecha de aviso'], now);
        if (days > 30) critico++;
        sumDays += days;
        
        const group = String(item.INGRP || item['Grupo Planificación'] || "Sin Asignar").trim();
        groupCounts[group] = (groupCounts[group] || 0) + 1;
    });

    const topGroup = Object.keys(groupCounts).sort((a,b) => groupCounts[b] - groupCounts[a])[0] || 'N/A';

    return {
        total: total,
        critico: critico,
        avgAge: Math.round(sumDays / total) || 0,
        topGroup: topGroup
    };
}

function processBacklogChartData(backlog) {
    const now = new Date();
    const groups = {};
    
    backlog.forEach(item => {
        const group = String(item.INGRP || item['Grupo Planificación'] || "Sin Asignar").trim();
        const days = calculateDaysBetween(item.QMDAT || item['Fecha de aviso'], now);
        
        if (!groups[group]) groups[group] = { saludable: 0, critico: 0 };
        if (days > 30) groups[group].critico++;
        else groups[group].saludable++;
    });

    const labels = Object.keys(groups).sort((a,b) => (groups[b].saludable + groups[b].critico) - (groups[a].saludable + groups[a].critico));
    
    return {
        labels: labels,
        saludable: labels.map(l => groups[l].saludable),
        critico: labels.map(l => groups[l].critico)
    };
}

// Iniciar aplicación
document.addEventListener('DOMContentLoaded', () => {
    // Escuchador de eventos iniciales
});

// ============================================================
// REPORTE DE ORDENES POR GRUPO DE PLANIFICACIÓN (IW38)
// ============================================================

/**
 * GENERACIÓN DE REPORTE DE ORDENES (IW38)
 */
async function generateIW38Report() {
    // Limpieza total antes de generar
    clearAllPrintContainers();

    // Forzar orientación vertical desde el inicio
    

    if (currentView !== 'ordenes') {
        showToast("Por favor, selecciona primero el módulo de 'Órdenes'.", "warning");
        return;
    }
    let data = globalData;
    const hasFilters = Object.values(selectedFilters || {}).some(arr => arr.length > 0) || (document.getElementById('text-search-input')?.value || "").trim() !== "";
    
    if (hasFilters) {
        data = lastFilteredData;
    } else if (lastFilteredData && lastFilteredData.length > 0) {
        data = lastFilteredData;
    }

    if (!data || data.length === 0) {
        showToast("No hay órdenes para generar el reporte con los filtros actuales.", "warning");
        return;
    }

    const container = document.getElementById('unified-report-print');
    container.innerHTML = '';
    container.classList.add('active-print', 'portrait-context');
    container.style.display = 'block';
    
    const dateStr = new Date().toLocaleDateString('es-CO');
    
    // Agrupamiento Matricial: PROCESO -> GRUPO PLANIFICACIÓN
    const matrixGroups = {};
    data.forEach(item => {
        const proceso = String(item.PROCESO || "Sin Proceso Definido").trim().toUpperCase();
        const group = String(item.INGRP || item.INGENIERO || item.PLANEADOR || item['Grupo Planificación'] || item['ING.RESPONSABLE'] || "Sin Asignar").trim();
        
        if (!matrixGroups[proceso]) matrixGroups[proceso] = {};
        if (!matrixGroups[proceso][group]) matrixGroups[proceso][group] = [];
        
        matrixGroups[proceso][group].push(item);
    });

    const allRows = [];
    Object.keys(matrixGroups).sort().forEach(procesoName => {
        // Calcular el total de órdenes en este proceso
        let procTotal = 0;
        Object.keys(matrixGroups[procesoName]).forEach(g => procTotal += matrixGroups[procesoName][g].length);
        
        // Header de Proceso (Peso alto)
        allRows.push({ type: 'process_header', name: procesoName, count: procTotal, weight: 3.5 });
        
        Object.keys(matrixGroups[procesoName]).sort().forEach(groupName => {
            // Header de Grupo/Especialidad
            allRows.push({ type: 'group_header', name: groupName, count: matrixGroups[procesoName][groupName].length, weight: 2.0 });
            
            // Datos
            matrixGroups[procesoName][groupName].forEach(row => {
                allRows.push({ type: 'data', content: row, weight: 1.3 }); // Aumentar ligeramente el peso de la fila
            });
        });
    });

    if (allRows.length === 0) return;

    const pages = [];
    let currentPageRows = [];
    let currentWeight = 0;
    const maxWeightFirst = 8.5;  // IW38 no tiene gráfica grande en pag 1
    const maxWeightNext = 12;    // Reducido para mayor margen de seguridad

    allRows.forEach(row => {
        const maxWeight = (pages.length === 0) ? maxWeightFirst : maxWeightNext;
        if (currentWeight + row.weight > maxWeight && currentPageRows.length > 0) {
            pages.push(currentPageRows);
            currentPageRows = [];
            currentWeight = 0;
        }
        currentPageRows.push(row);
        currentWeight += row.weight;
    });
    if (currentPageRows.length > 0) pages.push(currentPageRows);

    const totalPages = pages.length;
    let globalCostPlan = 0;
    let globalCostReal = 0;

    const parseCost = (val) => {
        if (!val) return 0;
        const cleaned = String(val).replace(/\$|\s|\./g, '').replace(',', '.');
        return parseFloat(cleaned) || 0;
    };

    data.forEach(item => {
        const cPlanVal = item['GESPLN'] || item['Costes plan totales'] || item['Costo Planificado'] || item['Costo Plan'] || 0;
        const cRealVal = item['GKSTI'] || item['Costes reales totales'] || item['Costo Real'] || 0;
        globalCostPlan += parseCost(cPlanVal);
        globalCostReal += parseCost(cRealVal);
    });
    
    let devGlobal = 0;
    if (globalCostPlan > 0) devGlobal = Math.round(((globalCostReal - globalCostPlan) / globalCostPlan) * 100);

    pages.forEach((pageRows, index) => {
        const p = index + 1;
        const pageDiv = document.createElement('div');
        pageDiv.className = 'report-page';
        pageDiv.innerHTML = `
            <div class="report-sidebar-red"></div>
            <table class="corporate-header-table">
                <tr>
                    <td colspan="2" class="header-title-main">PROCESO GESTIÓN DE MANTENIMIENTO</td>
                    <td style="width: 150px;">APOYO</td>
                    <td rowspan="3" class="header-logo-cell">
                        <div class="report-logo-dashboard">
                            <div class="tequendama-logo-elite" style="transform: scale(0.6);">
                                <div class="block block-l"></div><div class="block block-r"></div>
                            </div>
                            <div class="report-logo-text"><b>Tequendama</b><small>juntos construimos una Colombia mejor</small></div>
                        </div>
                    </td>
                </tr>
                <tr>
                    <td colspan="2" style="font-size: 0.9rem;">REPORTE EJECUTIVO DE CONTROL DE ÓRDENES Y COSTOS (IW38)</td>
                    <td>Código: RP-MT-02</td>
                </tr>
                <tr>
                    <td>Fecha: ${dateStr}</td>
                    <td>Versión: 1.0</td>
                    <td>PÁGINA ${p} DE ${totalPages}</td>
                </tr>
            </table>
            <div class="page-content-area" id="page-content-iw38-${p}"></div>
            <div class="report-footer-premium">
                <div class="footer-content-box">
                    <div class="footer-item"><i class='bx bx-phone'></i> 601 747 0301 - #823</div>
                    <div class="footer-item"><i class='bx bx-map-pin'></i> Oficinas Administrativas Carrera 11 # 75 – 19 | Bogotá D.C.</div>
                    <div class="footer-item"><i class='bx bx-buildings'></i> Planta de Producción Finca La maría | Suesca</div>
                    <div class="footer-item"><i class='bx bx-globe'></i> www.cementostequendama.com</div>
                </div>
            </div>
        `;
        container.appendChild(pageDiv);
        const contentArea = pageDiv.querySelector(`#page-content-iw38-${p}`);

        if (p === 1) {
            contentArea.innerHTML = `
                <div style="background: #f8fafc; border-radius: 12px; padding: 10px; margin-bottom: 10px; border: 1px solid #e2e8f0; display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px;">
                    <div style="text-align:center;"><small style="font-size:0.6rem; font-weight:700;">TOTAL ÓRDENES</small><br><b style="font-size:1.4rem;">${data.length}</b></div>
                    <div style="text-align:center;"><small style="font-size:0.6rem; font-weight:700;">PRESUPUESTO PLANEADO</small><br><b style="font-size:1.2rem; color:#0f172a;">$ ${globalCostPlan.toLocaleString('es-CO', {maximumFractionDigits:0})}</b></div>
                    <div style="text-align:center;"><small style="font-size:0.6rem; font-weight:700;">COSTO EJECUTADO / DESVIACIÓN</small><br><b style="font-size:1.2rem; color:${devGlobal > 0 ? '#ef4444' : '#10b981'};">$ ${globalCostReal.toLocaleString('es-CO', {maximumFractionDigits:0})} (${devGlobal > 0 ? '+' : ''}${devGlobal}%)</b></div>
                </div>
                <div style="margin-bottom: 10px;">
                    <h2 style="border-left: 5px solid #0f172a; padding-left: 15px; font-size: 1rem; color: #0f172a; margin-bottom: 5px;">1. Detalle Operativo y Financiero</h2>
                </div>
            `;
        }
        
        appendRowsToIW38Table(contentArea, pageRows);
    });
    
    const reportName = `Reporte_IW38_${new Date().toISOString().split('T')[0]}`;
    document.title = reportName;

    setTimeout(() => { 
        window.print(); 
        setTimeout(() => { 
            document.title = dashboardOriginalTitle;
            clearAllPrintContainers();
        }, 1000);
    }, 2000);
}

function appendRowsToIW38Table(container, rows) {
    if (rows.length === 0) return;
    let tableHtml = `<table class="backlog-table-premium"><thead><tr>
        <th style="width:12%">Orden</th>
        <th style="width:23%">Equipo / Desc.</th>
        <th style="width:15%">Status U.</th>
        <th style="width:10%">C. Plan</th>
        <th style="width:10%">C. Real</th>
        <th style="width:30%">Análisis y Alertas</th>
    </tr></thead><tbody>`;
    
    rows.forEach(row => {
        if (row.type === 'process_header') {
            tableHtml += `<tr><td colspan="6" style="background:#0f172a !important; color:#fff !important; font-size:0.9rem; padding:10px !important; text-align:center;">🏭 PROCESO: <b>${row.name}</b> (${row.count} órdenes)</td></tr>`;
        } else if (row.type === 'group_header') {
            tableHtml += `<tr class="specialty-header-row"><td colspan="6" style="background:#f1f5f9 !important; color:#0f172a !important; font-weight:800; border-top: 2px solid #cbd5e1 !important;">&nbsp;&nbsp;&nbsp;🔧 ESPECIALIDAD: ${row.name} (${row.count} órdenes)</td></tr>`;
        } else {
            const item = row.content;
            const ot = item.AUFNR || item.ORDEN || '';
            const eq = item.EQKTX || item['Denominación Equipo'] || '';
            let txt = item.KTEXT || item['Texto breve'] || '';
            if (txt.length > 60) txt = txt.substring(0, 60) + '...'; // Recortar descripción larga
            const userStatus = String(item.USTXT || item['Status usuario'] || item['Status'] || '').toUpperCase();
            const sysStatus = String(item.STTXT || item['Status sistema'] || '').toUpperCase();
            
            const parseCostRow = (val) => {
                if (!val) return 0;
                const cleaned = String(val).replace(/\$|\s|\./g, '').replace(',', '.');
                return parseFloat(cleaned) || 0;
            };

            const cPlan = parseCostRow(item['GESPLN'] || item['Costes plan totales'] || item['Costo Planificado'] || item['Costo Plan']);
            const cReal = parseCostRow(item['GKSTI'] || item['Costes reales totales'] || item['Costo Real']);
            
            const inicioProgStr = item.GSTRP || item['Inic.prog.'] || item['Inicio programado'] || '';
            
            let alertas = [];
            
            // Reglas de Negocio
            if (userStatus.includes('EJE')) {
                const days = calculateDaysBetween(inicioProgStr, new Date());
                if (days > 14 && !sysStatus.includes('CERR') && !sysStatus.includes('CTEC')) {
                    alertas.push(`<span style="color:#ef4444; font-weight:700;">[EJE] > 2 sem sin TECO</span>`);
                }
            }
            if (userStatus.includes('EMA')) {
                const start = parseSAPDate(inicioProgStr);
                if (start && start < new Date()) {
                    alertas.push(`<span style="color:#f59e0b; font-weight:700;">[EMA] Inicio vencido (Falla MRP/OC)</span>`);
                }
            }
            if (userStatus.includes('EPL')) {
                const days = calculateDaysBetween(item.ERDAT || item['Fecha de Creación'] || item['Creado el'] || inicioProgStr, new Date());
                if (days > 30) {
                    alertas.push(`<span style="color:#ef4444; font-weight:700;">[EPL] > 1 mes en plan</span>`);
                }
            }
            if (userStatus.includes('INT')) {
                alertas.push(`<span style="color:#3b82f6; font-weight:700;">[INT] Excepción operativa</span>`);
            }
            if (userStatus.includes('PRG')) {
                const start = parseSAPDate(inicioProgStr);
                if (start && calculateDaysBetween(inicioProgStr, new Date()) > 7) {
                    alertas.push(`<span style="color:#f59e0b; font-weight:700;">[PRG] > 1 sem sin ejecutar</span>`);
                }
            }
            
            // Alertas Financieras
            if (cPlan === 0 && !userStatus.includes('EPL') && !sysStatus.includes('CTEC')) {
                alertas.push(`<span style="color:#ef4444; font-weight:700;">Plan Deficiente ($0)</span>`);
            }
            if (cReal > cPlan && cPlan > 0) {
                alertas.push(`<span style="color:#ef4444; font-weight:700;">Sobrecosto (+${Math.round(((cReal-cPlan)/cPlan)*100)}%)</span>`);
            }
            if (cReal > 0 && cPlan === cReal && !sysStatus.includes('CTEC')) {
                alertas.push(`<span style="color:#10b981; font-weight:700;">Costo Cumplido, Req. TECO</span>`);
            }
            if (cReal === 0 && parseSAPDate(inicioProgStr) && parseSAPDate(inicioProgStr) < new Date() && !sysStatus.includes('CTEC') && !userStatus.includes('EMA')) {
                alertas.push(`<span style="color:#f59e0b; font-weight:700;">Horizonte Vencido</span>`);
            }

            const alertHtml = alertas.length > 0 ? alertas.join('<br>') : '<span style="color:#94a3b8">Bajo Control</span>';

            tableHtml += `<tr>
                <td style="font-weight:800;">${ot}</td>
                <td style="font-size:0.6rem; line-height:1.2;"><b>${eq}</b><br><span style="color:#475569">${txt}</span></td>
                <td style="font-size:0.6rem; font-weight:700;">${userStatus}</td>
                <td style="font-size:0.65rem;">$ ${cPlan.toLocaleString('es-CO', {maximumFractionDigits:0})}</td>
                <td style="font-size:0.65rem; color:${cReal>cPlan?'#ef4444':'#0f172a'};">$ ${cReal.toLocaleString('es-CO', {maximumFractionDigits:0})}</td>
                <td style="font-size:0.6rem;">${alertHtml}</td>
            </tr>`;
        }
    });
    tableHtml += `</tbody></table>`;
    container.innerHTML += tableHtml;
}

// ============================================================
// REPORTE MATRICIAL DE ÓRDENES (IW38) POR PROCESO Y MES
// ============================================================

/**
 * GENERACIÓN DE REPORTE MATRICIAL (IW38) PAGINADO Y COMPACTO
 */
async function generateIW38MatrixReport() {
    // Limpieza total antes de generar
    clearAllPrintContainers();

    // Forzar orientación horizontal desde el inicio


    if (currentView !== 'ordenes') {
        showToast("Por favor, selecciona primero el módulo de 'Órdenes'.", "warning");
        return;
    }
    let data = globalData;
    const hasFilters = Object.values(selectedFilters || {}).some(arr => arr.length > 0) || (document.getElementById('text-search-input')?.value || "").trim() !== "";
    
    if (hasFilters) {
        data = lastFilteredData;
    } else if (lastFilteredData && lastFilteredData.length > 0) {
        data = lastFilteredData;
    }

    if (!data || data.length === 0) {
        showToast("No hay órdenes para generar el reporte con los filtros actuales.", "warning");
        return;
    }

    const container = document.getElementById('unified-report-print');
    container.innerHTML = '';
    container.classList.add('active-print', 'landscape-context');
    container.style.display = 'block';
    
    // Hide other reports
    const backlogContainer = document.getElementById('backlog-report-print');
    if (backlogContainer) backlogContainer.style.display = 'none';
    const iw38Container = document.getElementById('iw38-report-print');
    if (iw38Container) iw38Container.style.display = 'none';

    const dateStr = new Date().toLocaleDateString('es-CO');
    
    // Nombres de meses para el reporte
    const monthNames = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"];

    // Variables para la matriz
    const matrix = {}; // process -> monthKey -> count
    const monthSet = new Set();
    const processTotals = {};
    const monthTotals = {};
    let grandTotal = 0;

    data.forEach(item => {
        const proceso = String(item.PROCESO || "Sin Proceso Definido").trim().toUpperCase();
        const inicioProgStr = item.GSTRP || item['Inic.prog.'] || item['Inicio programado'] || item['Inicio extremo'] || '';
        
        let monthKey = "S/F";
        let sortKey = "9999-99";

        const parsedDate = parseSAPDate(inicioProgStr);
        if (parsedDate) {
            const m = parsedDate.getMonth();
            const y = parsedDate.getFullYear().toString().substr(-2); // Año abreviado (ej. 26)
            monthKey = `${monthNames[m]} ${y}`;
            sortKey = `${parsedDate.getFullYear()}-${String(m).padStart(2, '0')}`;
        }

        const combinedKey = `${sortKey}|${monthKey}`;
        monthSet.add(combinedKey);

        if (!matrix[proceso]) matrix[proceso] = {};
        if (!matrix[proceso][monthKey]) matrix[proceso][monthKey] = 0;
        
        matrix[proceso][monthKey]++;
        
        processTotals[proceso] = (processTotals[proceso] || 0) + 1;
        monthTotals[monthKey] = (monthTotals[monthKey] || 0) + 1;
        grandTotal++;
    });

    const sortedMonthKeys = Array.from(monthSet).sort().map(k => k.split('|')[1]);
    const sortedProcesses = Object.keys(matrix).sort();

    // Paginación
    const pages = [];
    let currentPageRows = [];
    let currentWeight = 0;
    const maxWeightFirst = 10;  // Muy conservador para evitar saltos
    const maxWeightNext = 15;   // Muy conservador para evitar saltos

    sortedProcesses.forEach(proceso => {
        const maxWeight = (pages.length === 0) ? maxWeightFirst : maxWeightNext;
        if (currentWeight + 1 > maxWeight && currentPageRows.length > 0) {
            pages.push(currentPageRows);
            currentPageRows = [];
            currentWeight = 0;
        }
        currentPageRows.push(proceso);
        currentWeight += 1;
    });
    if (currentPageRows.length > 0) pages.push(currentPageRows);

    const totalPages = pages.length;

    pages.forEach((pageRows, index) => {
        const p = index + 1;
        const pageDiv = document.createElement('div');
        pageDiv.className = 'report-page-landscape';

        // Construir tabla HTML para esta página
        let tableHtml = `<table class="backlog-table-premium" style="font-size: 0.55rem; text-align: center; width: 100%; border-collapse: collapse;">
            <thead>
                <tr>
                    <th style="text-align: left; background:#0f172a; color:#fff; padding: 4px; width: 18%;">Proceso</th>`;
        
        sortedMonthKeys.forEach(m => {
            tableHtml += `<th style="background:#1e293b; color:#fff; padding: 4px; font-size: 0.5rem; letter-spacing: -0.5px;">${m}</th>`;
        });
        
        tableHtml += `<th style="background:#d32f2f; color:#fff; padding: 4px; width: 5%;">Total</th>
                </tr>
            </thead>
            <tbody>`;

        pageRows.forEach(proceso => {
            tableHtml += `<tr>
                <td style="text-align: left; font-weight: 700; background:#f8fafc; padding: 3px 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 150px;">${proceso}</td>`;
            
            sortedMonthKeys.forEach(m => {
                const count = matrix[proceso][m] || 0;
                tableHtml += `<td style="padding: 3px; border-left: 1px solid #f1f5f9;">${count > 0 ? count : ''}</td>`;
            });
            
            tableHtml += `<td style="font-weight: 800; background:#f1f5f9; padding: 3px; border-left: 1px solid #e2e8f0;">${processTotals[proceso]}</td>
            </tr>`;
        });

        // Fila de Totales Generales (Solo en la última página)
        if (p === totalPages) {
            tableHtml += `<tr style="font-weight: 900; background:#e2e8f0; border-top: 2px solid #cbd5e1;">
                <td style="text-align: left; padding: 6px;">Total general</td>`;
            
            sortedMonthKeys.forEach(m => {
                tableHtml += `<td style="padding: 6px; border-left: 1px solid #cbd5e1;">${monthTotals[m] || 0}</td>`;
            });
            
            tableHtml += `<td style="color:#b91c1c; padding: 6px; border-left: 1px solid #cbd5e1; font-size: 0.7rem;">${grandTotal}</td>
                </tr>`;
        }
        
        tableHtml += `</tbody></table>`;

        // Construir contenido de la página
        let pageContentHtml = `
            <div class="report-sidebar-red"></div>
            <table class="corporate-header-table" style="margin-bottom: 10px;">
                <tr>
                    <td colspan="2" class="header-title-main">PROCESO GESTIÓN DE MANTENIMIENTO</td>
                    <td style="width: 150px;">APOYO</td>
                    <td rowspan="3" class="header-logo-cell">
                        <div class="report-logo-dashboard">
                            <div class="tequendama-logo-elite" style="transform: scale(0.6);">
                                <div class="block block-l"></div><div class="block block-r"></div>
                            </div>
                            <div class="report-logo-text"><b>Tequendama</b><small>juntos construimos una Colombia mejor</small></div>
                        </div>
                    </td>
                </tr>
                <tr>
                    <td colspan="2" style="font-size: 0.9rem;">REPORTE MATRICIAL DE PLANIFICACIÓN (ÓRDENES POR MES)</td>
                    <td>Código: RP-MT-03</td>
                </tr>
                <tr>
                    <td>Fecha: ${dateStr}</td>
                    <td>Versión: 1.0</td>
                    <td>PÁGINA ${p} DE ${totalPages}</td>
                </tr>
            </table>
        `;

        if (p === 1) {
            pageContentHtml += `
                <div style="background: #f8fafc; border-radius: 8px; padding: 10px; margin-bottom: 15px; border: 1px solid #e2e8f0; display: flex; justify-content: space-around;">
                    <div style="text-align:center;"><small style="font-size:0.55rem; font-weight:700;">TOTAL ÓRDENES ANALIZADAS</small><br><b style="font-size:1.2rem;">${grandTotal}</b></div>
                    <div style="text-align:center;"><small style="font-size:0.55rem; font-weight:700;">PROCESOS DISTINTOS</small><br><b style="font-size:1.2rem;">${sortedProcesses.length}</b></div>
                    <div style="text-align:center;"><small style="font-size:0.55rem; font-weight:700;">MESES DE PLANIFICACIÓN</small><br><b style="font-size:1.2rem;">${sortedMonthKeys.length}</b></div>
                </div>
            `;
        }

        pageContentHtml += `
            <div class="page-content-area" style="margin-top: 10px;">
                <h2 style="border-left: 4px solid #0f172a; padding-left: 10px; font-size: 0.9rem; color: #0f172a; margin-bottom: 10px; line-height: 1;">Matriz de Cantidad de Órdenes (Proceso vs Inicio Programado)</h2>
                ${tableHtml}
            </div>
            
            <div class="report-footer-premium" style="bottom: 0.5cm;">
                <div class="footer-content-box">
                    <div class="footer-item"><i class='bx bx-phone'></i> 601 747 0301 - #823</div>
                    <div class="footer-item"><i class='bx bx-map-pin'></i> Oficinas Administrativas Carrera 11 # 75 – 19 | Bogotá D.C.</div>
                    <div class="footer-item"><i class='bx bx-buildings'></i> Planta de Producción Finca La maría | Suesca</div>
                    <div class="footer-item"><i class='bx bx-globe'></i> www.cementostequendama.com</div>
                </div>
            </div>
        `;
        
        pageDiv.innerHTML = pageContentHtml;
        container.appendChild(pageDiv);
    });

    setTimeout(() => { 
        window.print(); 
        setTimeout(() => { 
            clearAllPrintContainers();
        }, 1000);
    }, 2000);
}

// ============================================================
// REPORTE MATRICIAL DE AVISOS (IW28) POR PROCESO Y MES
// ============================================================

/**
 * GENERACIÓN DE REPORTE MATRICIAL (IW28) PAGINADO Y COMPACTO
 */
async function generateIW28MatrixReport() {
    // Limpieza total antes de generar
    clearAllPrintContainers();

    // Forzar orientación horizontal desde el inicio


    if (currentView !== 'avisos') {
        showToast("Por favor, selecciona primero el módulo de 'Avisos'.", "warning");
        return;
    }
    let data = globalData;
    const hasFilters = Object.values(selectedFilters || {}).some(arr => arr.length > 0) || (document.getElementById('text-search-input')?.value || "").trim() !== "";
    
    if (hasFilters) {
        data = lastFilteredData;
    } else if (lastFilteredData && lastFilteredData.length > 0) {
        data = lastFilteredData;
    }

    if (!data || data.length === 0) {
        showToast("No hay avisos para generar el reporte con los filtros actuales.", "warning");
        return;
    }

    const container = document.getElementById('unified-report-print');
    container.innerHTML = '';
    container.style.cssText = ""; // Limpiar cualquier estilo previo
    container.classList.add('active-print', 'landscape-context');
    container.style.display = 'block';
    
    // Hide other reports
    const backlogContainer = document.getElementById('backlog-report-print');
    if (backlogContainer) backlogContainer.style.display = 'none';
    const iw38Container = document.getElementById('iw38-report-print');
    if (iw38Container) iw38Container.style.display = 'none';
    const iw38MatrixContainer = document.getElementById('iw38-matrix-report-print');
    if (iw38MatrixContainer) iw38MatrixContainer.style.display = 'none';

    const dateStr = new Date().toLocaleDateString('es-CO');
    
    // Nombres de meses para el reporte
    const monthNames = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"];

    // Variables para la matriz
    const matrix = {}; // process -> monthKey -> count
    const monthSet = new Set();
    const processTotals = {};
    const monthTotals = {};
    let grandTotal = 0;

    data.forEach(item => {
        const proceso = String(item.PROCESO || "Sin Proceso Definido").trim().toUpperCase();
        const inicioProgStr = item.QMDAT || item['Fecha de aviso'] || '';
        
        let monthKey = "S/F";
        let sortKey = "9999-99";

        const parsedDate = parseSAPDate(inicioProgStr);
        if (parsedDate) {
            const m = parsedDate.getMonth();
            const y = parsedDate.getFullYear().toString().substr(-2); // Año abreviado (ej. 26)
            monthKey = `${monthNames[m]} ${y}`;
            sortKey = `${parsedDate.getFullYear()}-${String(m).padStart(2, '0')}`;
        }

        const combinedKey = `${sortKey}|${monthKey}`;
        monthSet.add(combinedKey);

        if (!matrix[proceso]) matrix[proceso] = {};
        if (!matrix[proceso][monthKey]) matrix[proceso][monthKey] = 0;
        
        matrix[proceso][monthKey]++;
        
        processTotals[proceso] = (processTotals[proceso] || 0) + 1;
        monthTotals[monthKey] = (monthTotals[monthKey] || 0) + 1;
        grandTotal++;
    });

    const sortedMonthKeys = Array.from(monthSet).sort().map(k => k.split('|')[1]);
    const sortedProcesses = Object.keys(matrix).sort();

    // Paginación
    const pages = [];
    let currentPageRows = [];
    let currentWeight = 0;
    const maxWeightFirst = 9;   // Reducido por seguridad 200mm altura
    const maxWeightNext = 14;   // Reducido por seguridad 200mm altura

    sortedProcesses.forEach(proceso => {
        const maxWeight = (pages.length === 0) ? maxWeightFirst : maxWeightNext;
        if (currentWeight + 1 > maxWeight && currentPageRows.length > 0) {
            pages.push(currentPageRows);
            currentPageRows = [];
            currentWeight = 0;
        }
        currentPageRows.push(proceso);
        currentWeight += 1;
    });
    if (currentPageRows.length > 0) pages.push(currentPageRows);

    const totalPages = pages.length;

    pages.forEach((pageRows, index) => {
        const p = index + 1;
        const pageDiv = document.createElement('div');
        pageDiv.className = 'report-page-landscape';

        // Construir tabla HTML para esta página
        let tableHtml = `<table class="backlog-table-premium" style="font-size: 0.55rem; text-align: center; width: 100%; border-collapse: collapse;">
            <thead>
                <tr>
                    <th style="text-align: left; background:#0f172a; color:#fff; padding: 4px; width: 18%;">Proceso</th>`;
        
        sortedMonthKeys.forEach(m => {
            tableHtml += `<th style="background:#1e293b; color:#fff; padding: 4px; font-size: 0.5rem; letter-spacing: -0.5px;">${m}</th>`;
        });
        
        tableHtml += `<th style="background:#db2777; color:#fff; padding: 4px; width: 5%;">Total</th>
                </tr>
            </thead>
            <tbody>`;

        pageRows.forEach(proceso => {
            tableHtml += `<tr>
                <td style="text-align: left; font-weight: 700; background:#f8fafc; padding: 3px 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 150px;">${proceso}</td>`;
            
            sortedMonthKeys.forEach(m => {
                const count = matrix[proceso][m] || 0;
                tableHtml += `<td style="padding: 3px; border-left: 1px solid #f1f5f9;">${count > 0 ? count : ''}</td>`;
            });
            
            tableHtml += `<td style="font-weight: 800; background:#f1f5f9; padding: 3px; border-left: 1px solid #e2e8f0;">${processTotals[proceso]}</td>
            </tr>`;
        });

        // Fila de Totales Generales (Solo en la última página)
        if (p === totalPages) {
            tableHtml += `<tr style="font-weight: 900; background:#e2e8f0; border-top: 2px solid #cbd5e1;">
                <td style="text-align: left; padding: 6px;">Total general</td>`;
            
            sortedMonthKeys.forEach(m => {
                tableHtml += `<td style="padding: 6px; border-left: 1px solid #cbd5e1;">${monthTotals[m] || 0}</td>`;
            });
            
            tableHtml += `<td style="color:#be185d; padding: 6px; border-left: 1px solid #cbd5e1; font-size: 0.7rem;">${grandTotal}</td>
                </tr>`;
        }
        
        tableHtml += `</tbody></table>`;

        // Construir contenido de la página
        let pageContentHtml = `
            <div class="report-sidebar-red" style="background: linear-gradient(180deg, #ec4899 0%, #be185d 100%);"></div>
            <table class="corporate-header-table" style="margin-bottom: 10px;">
                <tr>
                    <td colspan="2" class="header-title-main">PROCESO GESTIÓN DE MANTENIMIENTO</td>
                    <td style="width: 150px;">APOYO</td>
                    <td rowspan="3" class="header-logo-cell">
                        <div class="report-logo-dashboard">
                            <div class="tequendama-logo-elite" style="transform: scale(0.6);">
                                <div class="block block-l"></div><div class="block block-r"></div>
                            </div>
                            <div class="report-logo-text"><b>Tequendama</b><small>juntos construimos una Colombia mejor</small></div>
                        </div>
                    </td>
                </tr>
                <tr>
                    <td colspan="2" style="font-size: 0.9rem;">REPORTE MATRICIAL DE AVISOS POR MES</td>
                    <td>Código: RP-MT-04</td>
                </tr>
                <tr>
                    <td>Fecha: ${dateStr}</td>
                    <td>Versión: 1.0</td>
                    <td>PÁGINA ${p} DE ${totalPages}</td>
                </tr>
            </table>
        `;

        if (p === 1) {
            pageContentHtml += `
                <div style="background: #fdf2f8; border-radius: 8px; padding: 10px; margin-bottom: 5px; border: 1px solid #fbcfe8; display: flex; justify-content: space-around; color: #831843;">
                    <div style="text-align:center;"><small style="font-size:0.55rem; font-weight:700;">TOTAL AVISOS ANALIZADOS</small><br><b style="font-size:1.2rem;">${grandTotal}</b></div>
                    <div style="text-align:center;"><small style="font-size:0.55rem; font-weight:700;">PROCESOS DISTINTOS</small><br><b style="font-size:1.2rem;">${sortedProcesses.length}</b></div>
                    <div style="text-align:center;"><small style="font-size:0.55rem; font-weight:700;">MESES DE GENERACIÓN</small><br><b style="font-size:1.2rem;">${sortedMonthKeys.length}</b></div>
                </div>
            `;
        }

        pageContentHtml += `
            <div style="margin-bottom: 0px;">
                ${tableHtml}
            </div>
        `;
        
        if (p === totalPages) {
            pageContentHtml += `
                <div style="margin-top: 5px; font-size: 0.6rem; color: #64748b; border-top: 1px solid #e2e8f0; padding-top: 2px;">
                    * Reporte generado automáticamente por SAP Dashboard - Módulo IW28.<br>
                    * Los avisos sin Fecha definida se agrupan en la columna "S/F" (Sin Fecha).
                </div>
            `;
        }
        
        pageDiv.innerHTML = pageContentHtml;
        container.appendChild(pageDiv);
    });

    setTimeout(() => { 
        window.print(); 
        setTimeout(() => { 
            clearAllPrintContainers();
        }, 1000);
    }, 2000);
}

// --- REPORTE PROFESIONAL IWBK (DISPONIBILIDAD DE MATERIALES) ---
async function generateIWBKReport() {
    clearAllPrintContainers();
    if (currentView !== 'iwbk') {
        showToast("Por favor, selecciona primero el módulo de 'Disponibilidad Materiales'.", "warning");
        return;
    }
    const data = lastFilteredData.length > 0 ? lastFilteredData : globalData;
    if (!data || data.length === 0) {
        showToast("No hay datos para generar el reporte.", "warning");
        return;
    }

    const container = document.getElementById('unified-report-print');
    container.innerHTML = '';
    container.classList.add('active-print', 'portrait-context');
    container.style.display = 'block';

    const dateStr = new Date().toLocaleDateString('es-CO');

    // ── 2. Procesamiento con nueva lógica de negocio ──────────────────
    const parseQ = v => parseFloat(String(v || 0).replace(/\./g,'').replace(',','.')) || 0;
    const orderGroups = {};
    let cntAlert=0, cntOverdue=0, cntPending=0, cntExecuted=0;

    data.forEach(item => {
        const orderId = String(item.AUFNR || item.ORDEN || item.RSNUM || "SIN_ORDEN").trim();
        if (!orderGroups[orderId]) {
            const ini = item.FSAVD || item['Inicio Extremo'] || '';
            const fin = item.SSAVD || item['Fin Extremo']   || '';
            const proc = item.PROCESO || '';
            const grp = item.INGRP || '';
            orderGroups[orderId] = { id: orderId, inicioExt: ini, finExt: fin, proceso: proc, grupo: grp, items: [], worstPriority: 99 };
        }
        const st = getIWBKItemStatus(item);
        // Contar globales
        if (st.code==='alert')    cntAlert++;
        else if (st.code==='overdue')  cntOverdue++;
        else if (st.code==='pending')  cntPending++;
        else                           cntExecuted++;
        // Peor estado de la orden (menor priority = más crítico)
        if (st.priority < orderGroups[orderId].worstPriority) orderGroups[orderId].worstPriority = st.priority;
        orderGroups[orderId].items.push({
            mat:     (item.MATNR || "N/A").trim(),
            desc:    (item.MAKTX || item.MATXT || "Sin descripción").trim(),
            necesaria: parseQ(item.BDMNG),
            tomada:    parseQ(item.ENMNG),
            verificada:parseQ(item.VMENG),
            unit:    (item.MEINS || "UN").trim(),
            status:  st,
            pos:     item.VORNR || item.POSNN || item.POSNR || "-"
        });
    });

    // Ordenar: alertas primero, luego vencidos, pendientes, ejecutados
    const sortedOrders = Object.values(orderGroups)
        .sort((a, b) => a.worstPriority - b.worstPriority || a.id.localeCompare(b.id));

    // ── 3. Paginación ─────────────────────────────────────────────────
    const pages = [];
    let curPage = [], curW = 0;
    sortedOrders.forEach(order => {
        const maxW = pages.length === 0 ? 7 : 11;
        const w = 2 + order.items.length * 0.55;
        if (curW + w > maxW && curPage.length > 0) {
            pages.push(curPage); curPage = []; curW = 0;
        }
        curPage.push(order); curW += w;
    });
    if (curPage.length > 0) pages.push(curPage);

    // ── 4. HTML ───────────────────────────────────────────────────────
    pages.forEach((pageOrders, index) => {
        const p = index + 1;
        const pageEl = document.createElement('div');
        pageEl.className = 'report-page';
        if (index > 0) pageEl.classList.add('new-page');

        const headerHtml = `
            <div class="report-sidebar-red"></div>
            <table class="corporate-header-table">
                <tr>
                    <td colspan="2" class="header-title-main">PROCESO GESTIÓN DE MANTENIMIENTO</td>
                    <td style="width:150px;">APOYO</td>
                    <td rowspan="3" class="header-logo-cell">
                        <div class="report-logo-dashboard">
                            <div class="tequendama-logo-elite" style="transform:scale(0.6);">
                                <div class="block block-l"></div><div class="block block-r"></div>
                            </div>
                            <div class="report-logo-text"><b>Tequendama</b><small>juntos construimos una Colombia mejor</small></div>
                        </div>
                    </td>
                </tr>
                <tr>
                    <td colspan="2" style="font-size:0.9rem;">REPORTE DE DISPONIBILIDAD DE MATERIALES — IWBK</td>
                    <td>Código: RP-MT-03</td>
                </tr>
                <tr>
                    <td>Fecha: ${dateStr}</td>
                    <td>Versión: 3.0</td>
                    <td>PÁGINA ${p} DE ${pages.length}</td>
                </tr>
            </table>`;

        let summaryHtml = '';
        if (index === 0) {
            summaryHtml = `
                <div style="background:#f8fafc;border-radius:10px;padding:10px;margin-bottom:10px;border:1px solid #e2e8f0;display:grid;grid-template-columns:repeat(4,1fr);gap:8px;text-align:center;">
                    <div>
                        <small style="font-size:0.58rem;font-weight:800;color:#dc2626;display:block;">🔴 ALERTA PLANEACIÓN</small>
                        <b style="font-size:1.5rem;color:#dc2626;">${cntAlert}</b>
                        <small style="font-size:0.55rem;color:#64748b;display:block;">Verificada=0, no consumido</small>
                    </div>
                    <div>
                        <small style="font-size:0.58rem;font-weight:800;color:#ea580c;display:block;">⚠️ VENCIDOS</small>
                        <b style="font-size:1.5rem;color:#ea580c;">${cntOverdue}</b>
                        <small style="font-size:0.55rem;color:#64748b;display:block;">Inicio Extremo superado</small>
                    </div>
                    <div>
                        <small style="font-size:0.58rem;font-weight:800;color:#16a34a;display:block;">🟡 PENDIENTES</small>
                        <b style="font-size:1.5rem;color:#16a34a;">${cntPending}</b>
                        <small style="font-size:0.55rem;color:#64748b;display:block;">En tiempo, por tomar</small>
                    </div>
                    <div>
                        <small style="font-size:0.58rem;font-weight:800;color:#1d4ed8;display:block;">✅ EJECUTADOS</small>
                        <b style="font-size:1.5rem;color:#1d4ed8;">${cntExecuted}</b>
                        <small style="font-size:0.55rem;color:#64748b;display:block;">Necesaria = Tomada</small>
                    </div>
                </div>
                <div style="background:#fffbeb;border:1px solid #f59e0b;border-radius:8px;padding:6px 12px;margin-bottom:10px;font-size:0.6rem;color:#92400e;">
                    <b>📋 Leyenda:</b> <b style="color:#dc2626;">Alerta Planeación</b> = Cant.Verificada=0 sin consumo completo (posible error de salida).
                    <b style="color:#ea580c;">Vencido</b> = Material pendiente con fecha Inicio Extremo en el pasado.
                    <b style="color:#16a34a;">Pendiente</b> = Material por tomar, aún en tiempo.
                    <b style="color:#1d4ed8;">Ejecutado</b> = Cant.Necesaria = Cant.Tomada.
                </div>`;
        }

        const ordersHtml = pageOrders.map(order => {
            const wp = order.worstPriority;
            const borderColor = wp===1?'#dc2626': wp===2?'#ea580c': wp===3?'#16a34a':'#1d4ed8';
            const bgColor     = wp===1?'rgba(220,38,38,0.03)':wp===2?'rgba(234,88,12,0.03)':wp===3?'rgba(22,163,74,0.03)':'rgba(29,78,216,0.03)';
            const badge       = wp===1?'🔴 ALERTA PLANEACIÓN':wp===2?'⚠️ VENCIDA':wp===3?'🟡 PENDIENTE':'✅ EJECUTADA';

            return `
                <div style="margin-bottom:12px;border:1px solid ${borderColor};border-radius:8px;overflow:hidden;">
                    <div style="background:${bgColor};padding:5px 10px;border-bottom:1px solid ${borderColor};display:flex;justify-content:space-between;align-items:center;">
                        <div style="font-weight:800;color:#1e293b;font-size:0.72rem;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                            <span>ORDEN: ${order.id}</span>
                            ${order.proceso ? `<span style="font-size:0.55rem;font-weight:700;color:#ffffff;background:#0f172a;padding:1px 6px;border-radius:4px;text-transform:uppercase;">${order.proceso}</span>` : ''}
                            ${order.grupo ? `<span style="font-size:0.55rem;font-weight:700;color:#1e293b;background:rgba(30,41,59,0.08);padding:1px 6px;border-radius:4px;text-transform:uppercase;">${order.grupo}</span>` : ''}
                            ${order.inicioExt ? `<span style="font-size:0.58rem;font-weight:500;color:#64748b;margin-left:4px;">Inicio Ext: ${order.inicioExt}</span>` : ''}
                            ${order.finExt    ? `<span style="font-size:0.58rem;font-weight:500;color:#64748b;">| Fin Ext: ${order.finExt}</span>` : ''}
                        </div>
                        <div style="font-size:0.6rem;font-weight:800;color:${borderColor};">${badge}</div>
                    </div>
                    <table class="backlog-table-premium" style="margin-top:0;border:none;font-size:0.58rem;">
                        <thead>
                            <tr>
                                <th style="width:35px;">POS</th>
                                <th style="width:75px;">MATERIAL</th>
                                <th>DESCRIPCIÓN</th>
                                <th style="width:45px;text-align:center;">NECES.</th>
                                <th style="width:45px;text-align:center;">TOMADA</th>
                                <th style="width:45px;text-align:center;">VERIF.</th>
                                <th style="width:30px;text-align:center;">UM</th>
                                <th style="width:70px;text-align:center;">ESTADO</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${order.items
                                .sort((a,b) => a.status.priority - b.status.priority)
                                .map(it => `
                                <tr style="background:${it.status.bg};">
                                    <td>${it.pos}</td>
                                    <td style="font-family:monospace;font-weight:700;">${it.mat}</td>
                                    <td>${it.desc}</td>
                                    <td style="text-align:center;font-weight:600;">${it.necesaria}</td>
                                    <td style="text-align:center;">${it.tomada}</td>
                                    <td style="text-align:center;font-weight:800;color:${it.verificada===0&&it.necesaria!==it.tomada?'#dc2626':it.verificada>0?'#16a34a':'#1d4ed8'};">${it.verificada}</td>
                                    <td style="text-align:center;">${it.unit}</td>
                                    <td style="text-align:center;">
                                        <span style="font-size:0.55rem;font-weight:700;color:${it.status.color};background:${it.status.bg};padding:2px 4px;border-radius:4px;white-space:nowrap;">
                                            ${it.status.icon} ${it.status.label}
                                        </span>
                                    </td>
                                </tr>`).join('')}
                        </tbody>
                    </table>
                </div>`;
        }).join('');

        const footerHtml = `
            <div class="report-footer-premium">
                <div class="footer-content-box">
                    <div class="footer-item"><i class='bx bx-phone'></i> 601 747 0301 - #823</div>
                    <div class="footer-item"><i class='bx bx-map-pin'></i> Oficinas Administrativas Carrera 11 # 75 – 19 | Bogotá D.C.</div>
                    <div class="footer-item"><i class='bx bx-buildings'></i> Planta de Producción Finca La maría | Suesca</div>
                    <div class="footer-item"><i class='bx bx-globe'></i> www.cementostequendama.com</div>
                </div>
            </div>`;

        pageEl.innerHTML = headerHtml + summaryHtml + ordersHtml + footerHtml;
        container.appendChild(pageEl);
    });

    // ── 5. Imprimir ───────────────────────────────────────────────────
    const reportName = `Disponibilidad_IWBK_${new Date().toISOString().split('T')[0]}`;
    document.title = reportName;
    showToast("Generando reporte de disponibilidad...", "success");
    setTimeout(() => {
        window.print();
        setTimeout(() => {
            document.title = dashboardOriginalTitle;
            clearAllPrintContainers();
        }, 1500);
    }, 800);
}

// --- REPORTE PROFESIONAL MB52 (GESTIÓN DE STOCK Y PERMANENCIA) ---
async function generateMB52Report() {
    clearAllPrintContainers();
    
    if (currentView !== 'mb52') {
        showToast("Por favor, selecciona primero el módulo de 'Gestión de Stock'.", "warning");
        return;
    }

    const data = lastFilteredData.length > 0 ? lastFilteredData : globalData;
    if (!data || data.length === 0) {
        showToast("No hay datos de stock para generar el reporte.", "warning");
        return;
    }

    const container = document.getElementById('unified-report-print');
    container.innerHTML = '';
    container.classList.add('active-print', 'portrait-context');
    container.style.display = 'block';

    const dateStr = new Date().toLocaleDateString('es-CO');
    const timeStr = new Date().toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit' });

    // 1. Análisis de Permanencia y Almacenes
    const storageGroups = {};
    let totalStockValue = 0;
    let criticalAgingCount = 0;
    let criticalAgingValue = 0;
    const now = new Date();

    data.forEach(item => {
        const alm = (item.LGORT || item.ALMACEN || "S/ALM").trim().toUpperCase();
        if (!storageGroups[alm]) {
            storageGroups[alm] = { id: alm, items: [], totalVal: 0, criticalItems: 0 };
        }

        // Determinar Valor
        let val = parseFloat(String(item.SALK3 || item.VALOR || 0).replace(/[$.]/g, '').replace(',', '.')) || 0;
        storageGroups[alm].totalVal += val;
        totalStockValue += val;

        // Determinar Antigüedad (Heurística de fecha)
        // Buscamos campos comunes de fecha en MB52 o Batch
        let itemDate = null;
        const dateKeys = ['BUDAT', 'DLV', 'FECHA', 'FECHA_ENTRADA', 'CPUDT'];
        for (let k of dateKeys) {
            if (item[k]) {
                itemDate = parseSAPDate(item[k]);
                if (itemDate) break;
            }
        }

        // Si no hay fecha explícita, intentamos parsear el Lote (CHARG) si tiene formato fecha (ej: 20240115)
        if (!itemDate && item.CHARG && /^\d{8}$/.test(item.CHARG)) {
            const y = item.CHARG.substring(0,4);
            const m = item.CHARG.substring(4,6);
            const d = item.CHARG.substring(6,8);
            itemDate = new Date(`${y}-${m}-${d}`);
        }

        let days = 0;
        if (itemDate && !isNaN(itemDate.getTime())) {
            days = Math.floor((now - itemDate) / (1000 * 60 * 60 * 24));
        }

        const isCustodia = alm.includes("CUSTODIA") || alm.includes("TEMPORAL");
        const isCritical = isCustodia && days > 30;

        if (isCritical) {
            criticalAgingCount++;
            criticalAgingValue += val;
            storageGroups[alm].criticalItems++;
        }

        storageGroups[alm].items.push({
            mat: (item.MATNR || "N/A").trim(),
            desc: (item.MAKTX || item.MATXT || "Sin descripción").trim(),
            batch: (item.CHARG || "-").trim(),
            qty: parseFloat(String(item.LABST || 0).replace(',', '.')) || 0,
            val: val,
            unit: (item.MEINS || "UN").trim(),
            days: days,
            isCritical: isCritical
        });
    });

    const sortedAlmacenes = Object.keys(storageGroups).sort((a, b) => {
        // Almacenes con más críticos primero
        if (storageGroups[b].criticalItems !== storageGroups[a].criticalItems) {
            return storageGroups[b].criticalItems - storageGroups[a].criticalItems;
        }
        return storageGroups[b].totalVal - storageGroups[a].totalVal;
    });

    // 2. Paginación robusta por Chunks de Almacén (evita recortes de almacenes largos como Custodia)
    const pages = [];
    let currentPageChunks = [];
    let currentWeight = 0;
    
    const maxWeightFirst = 7.5; // Más espacio para el resumen en la primera página
    const maxWeightNext = 11.5; // Margen de seguridad para evitar saltos indeseados

    sortedAlmacenes.forEach(almKey => {
        const alm = storageGroups[almKey];
        const items = alm.items;
        let itemIndex = 0;
        let isContinuation = false;

        while (itemIndex < items.length) {
            const maxW = (pages.length === 0) ? maxWeightFirst : maxWeightNext;
            
            // Determinar cuánto peso nos queda libre en esta página
            const availableWeight = maxW - currentWeight;
            
            // Si el espacio libre restante es muy pequeño, forzamos salto de página preventivo
            if (availableWeight < 2.5 && currentPageChunks.length > 0) {
                pages.push(currentPageChunks);
                currentPageChunks = [];
                currentWeight = 0;
                continue; 
            }

            // Calcular cuántos ítems caben exactamente en la página actual
            // Base del contenedor = 1.8. Cada ítem = 0.35 de peso.
            const calculatedMaxItems = Math.floor((availableWeight - 1.8) / 0.35);
            // Asegurar que al menos quepa 1 ítem, pero limitar a un máximo razonable por tabla (ej. 20)
            const chunkSize = Math.max(1, Math.min(20, calculatedMaxItems, items.length - itemIndex));

            const chunkItems = items.slice(itemIndex, itemIndex + chunkSize);
            const chunkWeight = 1.8 + (chunkItems.length * 0.35);

            // Si meter este chunk excede el peso de la página actual y ya tenemos elementos,
            // saltamos de página para re-evaluarlo de forma limpia.
            if (currentWeight + chunkWeight > maxW && currentPageChunks.length > 0) {
                pages.push(currentPageChunks);
                currentPageChunks = [];
                currentWeight = 0;
                continue;
            }

            currentPageChunks.push({
                id: alm.id,
                totalVal: alm.totalVal,
                criticalItems: alm.criticalItems,
                isContinuation: isContinuation,
                items: chunkItems
            });

            currentWeight += chunkWeight;
            itemIndex += chunkSize;
            isContinuation = true;
        }
    });

    if (currentPageChunks.length > 0) {
        pages.push(currentPageChunks);
    }

    // 3. Generación HTML
    pages.forEach((pageAlms, index) => {
        const p = index + 1;
        const pageEl = document.createElement('div');
        pageEl.className = 'report-page';
        if (index > 0) pageEl.classList.add('new-page');

        let headerHtml = `
            <div class="report-sidebar-red"></div>
            <table class="corporate-header-table">
                <tr>
                    <td colspan="2" class="header-title-main">PROCESO GESTIÓN DE MANTENIMIENTO</td>
                    <td style="width: 150px;">APOYO</td>
                    <td rowspan="3" class="header-logo-cell">
                        <div class="report-logo-dashboard">
                            <div class="tequendama-logo-elite" style="transform: scale(0.6);">
                                <div class="block block-l"></div><div class="block block-r"></div>
                            </div>
                            <div class="report-logo-text"><b>Tequendama</b><small>juntos construimos una Colombia mejor</small></div>
                        </div>
                    </td>
                </tr>
                <tr>
                    <td colspan="2" style="font-size: 0.9rem;">INFORME DE CONTROL DE INVENTARIO Y PERMANENCIA</td>
                    <td>Código: RP-MT-04</td>
                </tr>
                <tr>
                    <td>Fecha: ${dateStr}</td>
                    <td>Versión: 3.1</td>
                    <td>PÁGINA ${p} DE ${pages.length}</td>
                </tr>
            </table>
        `;

        let summaryHtml = '';
        if (index === 0) {
            summaryHtml = `
                <div style="background: #f8fafc; border-radius: 12px; padding: 10px; margin-bottom: 10px; border: 1px solid #e2e8f0; display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px;">
                    <div style="text-align:center;"><small style="font-size:0.6rem; font-weight:700;">VALOR INVENTARIO</small><br><b style="font-size:1.1rem; color:#8b5cf6;">${formatCurrencyExpert(totalStockValue)}</b></div>
                    <div style="text-align:center;"><small style="font-size:0.6rem; font-weight:700;">ITEMS CRÍTICOS (>30D)</small><br><b style="font-size:1.4rem; color:#ef4444;">${criticalAgingCount}</b></div>
                    <div style="text-align:center;"><small style="font-size:0.6rem; font-weight:700;">CAPITAL EN CUSTODIA</small><br><b style="font-size:1.1rem; color:#f59e0b;">${formatCurrencyExpert(criticalAgingValue)}</b></div>
                    <div style="text-align:center;"><small style="font-size:0.6rem; font-weight:700;">ROTACIÓN EFICIENTE</small><br><b style="font-size:1.4rem; color:#10b981;">${Math.round(((data.length - criticalAgingCount) / data.length) * 100)}%</b></div>
                </div>
            `;
        }

        let almsHtml = pageAlms.map(alm => {
            const isCustodia = alm.id.includes("CUSTODIA") || alm.id.includes("TEMPORAL");
            const headerColor = isCustodia ? '#8b5cf6' : '#64748b';
            
            const displayName = alm.isContinuation ? `${alm.id} (Continúa)` : alm.id;
            const alertTag = (!alm.isContinuation && alm.criticalItems > 0) ? `<span style="background:#ef4444; color:white; padding:2px 8px; border-radius:4px; font-size:0.5rem; margin-left:10px;">ALERTA PERMANENCIA</span>` : '';

            return `
                <div style="margin-bottom: 15px; border: 1px solid ${headerColor}; border-radius: 8px; overflow: hidden; page-break-inside: avoid;">
                    <div style="background: ${isCustodia ? 'rgba(139, 92, 246, 0.05)' : '#f8fafc'}; padding: 6px 12px; border-bottom: 1px solid ${headerColor}; display: flex; justify-content: space-between; align-items: center;">
                        <div style="font-weight: 800; color: #1e293b; font-size: 0.75rem;">
                            ALMACÉN: ${displayName} ${alertTag}
                        </div>
                        <div style="font-size: 0.7rem; font-weight: 700; color: ${headerColor};">
                            ${alm.isContinuation ? '<small style="font-weight:500; color:#94a3b8;">(Viene de pág. anterior)</small>' : `VALOR: ${formatCurrencyExpert(alm.totalVal)}`}
                        </div>
                    </div>
                    <table class="backlog-table-premium" style="margin-top: 0; border: none; font-size: 0.6rem;">
                        <thead>
                            <tr>
                                <th style="width: 80px;">MATERIAL</th>
                                <th>DESCRIPCIÓN</th>
                                <th style="width: 60px; text-align: center;">LOTE</th>
                                <th style="width: 40px; text-align: center;">CANT.</th>
                                <th style="width: 80px; text-align: right;">VALOR</th>
                                <th style="width: 40px; text-align: center;">DÍAS</th>
                                <th style="width: 30px; text-align: center;">ST</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${alm.items.map(it => {
                                const statusIcon = it.isCritical ? '🔴' : (it.days > 15 ? '🟡' : '🟢');
                                return `
                                    <tr style="${it.isCritical ? 'background:rgba(239, 68, 68, 0.05)' : ''}">
                                        <td style="font-family: monospace; font-weight: 700;">${it.mat}</td>
                                        <td>${it.desc}</td>
                                        <td style="text-align: center;">${it.batch}</td>
                                        <td style="text-align: center; font-weight: 600;">${it.qty}</td>
                                        <td style="text-align: right; font-weight: 700;">${formatCurrencyExpert(it.val)}</td>
                                        <td style="text-align: center; font-weight: 800; color:${it.isCritical ? '#ef4444' : '#1e293b'}">${it.days > 0 ? it.days : '-'}</td>
                                        <td style="text-align: center; font-size: 0.9rem;">${statusIcon}</td>
                                    </tr>
                                `;
                            }).join('')}
                        </tbody>
                    </table>
                </div>
            `;
        }).join('');

        const footerHtml = `
            <div class="report-footer-premium">
                <div class="footer-content-box">
                    <div class="footer-item"><i class='bx bx-phone'></i> 601 747 0301 - #823</div>
                    <div class="footer-item"><i class='bx bx-map-pin'></i> Oficinas Administrativas Carrera 11 # 75 – 19 | Bogotá D.C.</div>
                    <div class="footer-item"><i class='bx bx-buildings'></i> Planta de Producción Finca La maría | Suesca</div>
                    <div class="footer-item"><i class='bx bx-globe'></i> www.cementostequendama.com</div>
                </div>
            </div>
        `;

        pageEl.innerHTML = headerHtml + summaryHtml + almsHtml + footerHtml;
        container.appendChild(pageEl);
    });

    const reportName = `Maestro_Materiales_MB52_${new Date().toISOString().split('T')[0]}`;
    document.title = reportName;

    showToast("Generando reporte de permanencia stock...", "success");
    setTimeout(() => {
        window.print();
        setTimeout(() => {
            document.title = dashboardOriginalTitle;
            clearAllPrintContainers();
        }, 1500);
    }, 800);
}

// --- REPORTE PROFESIONAL MATCH IWBK x MB52 (PLANEACIÓN AVANZADA) ---
async function generateMatchReport() {
    clearAllPrintContainers();
    
    if (currentView !== 'match') {
        showToast("Por favor, selecciona primero el módulo de 'Cruce IWBK x MB52'.", "warning");
        return;
    }

    const data = lastFilteredData.length > 0 ? lastFilteredData : globalData;
    if (!data || data.length === 0) {
        showToast("No hay datos cruzados para generar el reporte.", "warning");
        return;
    }

    const container = document.getElementById('unified-report-print');
    container.innerHTML = '';
    container.classList.add('active-print', 'portrait-context'); // Volver a vertical para consistencia corporativa
    container.style.display = 'block';

    const dateStr = new Date().toLocaleDateString('es-CO');
    const timeStr = new Date().toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit' });

    // 1. Análisis de Cobertura y Abastecimiento
    const orderGroups = {};
    let totalItems = 0;
    let availableItems = 0;
    let missingValue = 0;
    const ordersReadySet = new Set();
    const allOrdersSet = new Set();

    data.forEach(item => {
        const orderId = String(item.AUFNR || item.ORDEN || "S/ORDEN").trim();
        if (!orderGroups[orderId]) {
            orderGroups[orderId] = { 
                id: orderId, 
                proceso: (item.PROCESO || "GENERAL").trim(),
                items: [],
                allOk: true,
                worstIwbkPriority: 99
            };
        }
        allOrdersSet.add(orderId);

        // Clasificación de negocio IWBK (misma lógica que en el módulo IWBK puro)
        const iwbkSt = getIWBKItemStatus(item);

        const isAvailable = item.STOCK_OK === true || item.STOCK_OK === 'true';
        const req   = parseFloat(String(item.BDMNG || 0).replace(',', '.')) || 0;
        const comm  = parseFloat(String(item.VMENG || 0).replace(',', '.')) || 0;
        const stock = parseFloat(String(item.LABST_MB52 || 0).replace(',', '.')) || 0;
        const delta = parseFloat(String(item.STOCK_DELTA || 0).replace(',', '.')) || 0;
        const val   = parseFloat(String(item.SALK3_MB52 || 0).replace(/[$.]/g, '').replace(',', '.')) || 0;

        // ── Regla clave: los ítems EJECUTADOS ya no necesitan abastecimiento
        const needsStock = iwbkSt.code !== 'executed';

        if (needsStock) {
            if (isAvailable) {
                availableItems++;
            } else {
                orderGroups[orderId].allOk = false;
                if (delta < 0) {
                    const unitPrice = stock > 0 ? val / stock : 0;
                    missingValue += Math.abs(delta) * unitPrice;
                }
            }
            totalItems++; // Solo contar ítems que realmente necesitan stock
        }

        // Peor estado IWBK de la orden (para ordenar)
        if (iwbkSt.priority < orderGroups[orderId].worstIwbkPriority) {
            orderGroups[orderId].worstIwbkPriority = iwbkSt.priority;
        }

        orderGroups[orderId].items.push({
            mat:        (item.MATNR || "N/A").trim(),
            desc:       (item.MAKTX || item.MATXT || "Sin descripción").trim(),
            req, comm, stock, delta,
            almacenes:  (item.LGORT_MB52 || "SIN STOCK").trim(),
            isAvailable,
            needsStock,
            iwbkSt,
            unit:       (item.MEINS || item.MEINS_MB52 || "UN").trim()
        });
    });

    // Contar órdenes listas (solo considerando ítems que necesitan stock)
    Object.values(orderGroups).forEach(og => {
        const pending = og.items.filter(i => i.needsStock);
        if (pending.length === 0 || pending.every(i => i.isAvailable)) ordersReadySet.add(og.id);
    });

    const sortedOrders = Object.values(orderGroups).sort((a, b) => {
        // Primero por prioridad IWBK (alertas primero), luego por proceso, luego si está lista o no
        if (a.worstIwbkPriority !== b.worstIwbkPriority) return a.worstIwbkPriority - b.worstIwbkPriority;
        if (a.proceso !== b.proceso) return a.proceso.localeCompare(b.proceso);
        if (a.allOk !== b.allOk) return a.allOk ? 1 : -1;
        return a.id.localeCompare(b.id);
    });

    // 2. Paginación (Portrait)
    const pages = [];
    let currentPageItems = [];
    let currentWeight = 0;
    const maxWeightFirst = 8; // Espacio para el resumen ejecutivo
    const maxWeightNext = 11;

    sortedOrders.forEach(order => {
        const maxW = (pages.length === 0) ? maxWeightFirst : maxWeightNext;
        const orderWeight = 2.5 + (order.items.length * 0.5);

        if (currentWeight + orderWeight > maxW && currentPageItems.length > 0) {
            pages.push(currentPageItems);
            currentPageItems = [];
            currentWeight = 0;
        }
        currentPageItems.push(order);
        currentWeight += orderWeight;
    });
    if (currentPageItems.length > 0) pages.push(currentPageItems);

    // 3. Generación HTML
    pages.forEach((pageOrders, index) => {
        const p = index + 1;
        const pageEl = document.createElement('div');
        pageEl.className = 'report-page';
        if (index > 0) pageEl.classList.add('new-page');

        let headerHtml = `
            <div class="report-sidebar-red"></div>
            <table class="corporate-header-table">
                <tr>
                    <td colspan="2" class="header-title-main">PROCESO GESTIÓN DE MANTENIMIENTO</td>
                    <td style="width: 150px;">APOYO</td>
                    <td rowspan="3" class="header-logo-cell">
                        <div class="report-logo-dashboard">
                            <div class="tequendama-logo-elite" style="transform: scale(0.6);">
                                <div class="block block-l"></div><div class="block block-r"></div>
                            </div>
                            <div class="report-logo-text"><b>Tequendama</b><small>juntos construimos una Colombia mejor</small></div>
                        </div>
                    </td>
                </tr>
                <tr>
                    <td colspan="2" style="font-size: 0.9rem;">ROADMAP DE ABASTECIMIENTO PARA MANTENIMIENTO</td>
                    <td>Código: RP-MT-05</td>
                </tr>
                <tr>
                    <td>Fecha: ${dateStr}</td>
                    <td>Versión: 4.0</td>
                    <td>PÁGINA ${p} DE ${pages.length}</td>
                </tr>
            </table>
        `;

        let summaryHtml = '';
        if (index === 0) {
            summaryHtml = `
                <div style="background: #f8fafc; border-radius: 12px; padding: 10px; margin-bottom: 10px; border: 1px solid #e2e8f0; display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px;">
                    <div style="text-align:center;"><small style="font-size:0.6rem; font-weight:700;">COBERTURA GLOBAL</small><br><b style="font-size:1.4rem; color:#10b981;">${Math.round((availableItems / totalItems) * 100)}%</b></div>
                    <div style="text-align:center;"><small style="font-size:0.6rem; font-weight:700;">ÓRDENES LISTAS</small><br><b style="font-size:1.4rem; color:#3b82f6;">${ordersReadySet.size} / ${allOrdersSet.size}</b></div>
                    <div style="text-align:center;"><small style="font-size:0.6rem; font-weight:700;">VALOR EN RIESGO</small><br><b style="font-size:1.1rem; color:#ef4444;">${formatCurrencyExpert(missingValue)}</b></div>
                </div>
            `;
        }

        let ordersHtml = pageOrders.map(order => {
            const wp = order.worstIwbkPriority;
            const statusColor = !order.allOk ? '#f59e0b' : '#10b981';
            const statusText  = !order.allOk ? 'PENDIENTE STOCK' : 'LIBERADA';
            const bgColor     = !order.allOk ? 'rgba(245,158,11,0.05)' : 'rgba(16,185,129,0.05)';
            const iwbkBadge   = wp===1?'🔴 ALERTA PLAN.':wp===2?'⚠️ VENCIDA':wp===3?'🟡 PENDIENTE':'✅ EJECUTADA';
            const iwbkColor   = wp===1?'#dc2626':wp===2?'#ea580c':wp===3?'#16a34a':'#1d4ed8';

            return `
                <div style="margin-bottom:12px;border:1px solid ${statusColor};border-radius:8px;overflow:hidden;">
                    <div style="background:${bgColor};padding:5px 10px;border-bottom:1px solid ${statusColor};display:flex;justify-content:space-between;align-items:center;">
                        <div style="font-weight:800;color:#1e293b;font-size:0.72rem;">
                            ORDEN: ${order.id} <span style="color:#64748b;font-weight:700;">[${order.proceso}]</span>
                        </div>
                        <div style="display:flex;gap:8px;align-items:center;">
                            <span style="font-size:0.58rem;font-weight:700;color:${iwbkColor};">${iwbkBadge}</span>
                            <span style="font-size:0.6rem;font-weight:800;color:${statusColor};">${statusText}</span>
                        </div>
                    </div>
                    <table class="backlog-table-premium" style="margin-top:0;border:none;font-size:0.58rem;">
                        <thead>
                            <tr>
                                <th style="width:75px;">MATERIAL</th>
                                <th>DESCRIPCIÓN</th>
                                <th style="width:38px;text-align:center;">REQ.</th>
                                <th style="width:38px;text-align:center;">VERIF.</th>
                                <th style="width:38px;text-align:center;">STK</th>
                                <th style="width:38px;text-align:center;">GAP</th>
                                <th style="width:90px;">ALMACÉN</th>
                                <th style="width:28px;text-align:center;">ST</th>
                                <th style="width:68px;text-align:center;">EST. IWBK</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${order.items.map(it => {
                                const deltaColor = it.delta < 0 ? '#ef4444' : '#10b981';
                                const rowBg = !it.needsStock ? 'background:rgba(29,78,216,0.04);opacity:0.75;' : '';
                                return `
                                <tr style="${rowBg}">
                                    <td style="font-family:monospace;font-weight:700;">${it.mat}</td>
                                    <td>${it.desc}</td>
                                    <td style="text-align:center;">${it.req}</td>
                                    <td style="text-align:center;color:#64748b;">${it.comm}</td>
                                    <td style="text-align:center;color:#3b82f6;font-weight:700;">${it.stock}</td>
                                    <td style="text-align:center;font-weight:900;color:${deltaColor};">${it.delta}</td>
                                    <td style="font-size:0.52rem;color:#64748b;">${it.almacenes}</td>
                                    <td style="text-align:center;font-size:0.85rem;">${it.needsStock ? (it.isAvailable ? '✅' : '❌') : '—'}</td>
                                    <td style="text-align:center;">
                                        <span style="font-size:0.5rem;font-weight:700;color:${it.iwbkSt.color};background:${it.iwbkSt.bg};padding:1px 3px;border-radius:3px;white-space:nowrap;">
                                            ${it.iwbkSt.icon} ${it.iwbkSt.label}
                                        </span>
                                    </td>
                                </tr>`;
                            }).join('')}
                        </tbody>
                    </table>
                </div>`;
        }).join('');

        const footerHtml = `
            <div class="report-footer-premium">
                <div class="footer-content-box">
                    <div class="footer-item"><i class='bx bx-phone'></i> 601 747 0301 - #823</div>
                    <div class="footer-item"><i class='bx bx-map-pin'></i> Oficinas Administrativas Carrera 11 # 75 – 19 | Bogotá D.C.</div>
                    <div class="footer-item"><i class='bx bx-buildings'></i> Planta de Producción Finca La maría | Suesca</div>
                    <div class="footer-item"><i class='bx bx-globe'></i> www.cementostequendama.com</div>
                </div>
            </div>
        `;

        pageEl.innerHTML = headerHtml + summaryHtml + ordersHtml + footerHtml;
        container.appendChild(pageEl);
    });

    const reportName = `Reporte_Cruce_Materiales_${new Date().toISOString().split('T')[0]}`;
    document.title = reportName;

    showToast("Generando Roadmap de Abastecimiento...", "success");
    setTimeout(() => {
        window.print();
        setTimeout(() => {
            document.title = dashboardOriginalTitle;
            clearAllPrintContainers();
        }, 1500);
    }, 800);
}
