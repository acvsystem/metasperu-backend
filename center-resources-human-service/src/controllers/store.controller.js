import { getIO, requestAccessCheckinoutServer } from '../config/socket.js';
import { emailService } from '../services/email.service.js';
import { pool } from '../config/db.js';
import { dev_pool } from '../config/dev_bd.js';
import fs from 'fs/promises';

const arDataAsistenciaEmpleados = [{
    ejb: []
}];

const pushEmailQueue = (data) => {
    emailService.pushToEmailQueue(data).catch((error) => {
        console.error('Error enviando correo a RabbitMQ:', error.message);
    });
};

const getHoraMarcacion = (value) => {
    if (!value || typeof value !== 'string') return null;
    const parts = value.trim().split(' ');
    return parts.length > 1 ? parts[1] : parts[0];
};

const normalizarFechaReferencia = (fechaRef) => {
    const raw = String(fechaRef || '').split(' al ')[0].split(' ')[0].trim();
    if (!raw) return null;

    if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(raw)) {
        const [anio, mes, dia] = raw.split('-');
        return `${anio}-${mes.padStart(2, '0')}-${dia.padStart(2, '0')}`;
    }

    if (/^\d{1,2}[-/]\d{1,2}[-/]\d{4}$/.test(raw)) {
        const [dia, mes, anio] = raw.split(/[-/]/);
        return `${anio}-${mes.padStart(2, '0')}-${dia.padStart(2, '0')}`;
    }

    return raw;
};

const fechaKey = (value) => {
    if (!value) return '';
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
        const y = value.getFullYear();
        const m = String(value.getMonth() + 1).padStart(2, '0');
        const d = String(value.getDate()).padStart(2, '0');
        return `${y}-${m}-${d}`;
    }
    return normalizarFechaReferencia(value);
};

const normalizarDocumento = (value) => String(value || '').trim();

export const storeController = {

    postAccessCheckinout: async (req, res) => {
        const { fecha_desde, fecha_hasta, documento, socketId } = req.body;

        if (!fecha_desde || !fecha_hasta) {
            return res.status(400).json({
                success: false,
                message: 'fecha_desde y fecha_hasta son requeridos'
            });
        }

        try {
            const requestId = Math.random().toString(36).substring(2, 10).toUpperCase();
            const fechaDesdeNormalizada = normalizarFechaReferencia(fecha_desde);
            const fechaHastaNormalizada = normalizarFechaReferencia(fecha_hasta);
            const payload = {
                request_id: requestId,
                fecha_desde: fechaDesdeNormalizada,
                fecha_hasta: fechaHastaNormalizada,
                documento: documento || null,
                socketId: socketId || null
            };

            const response = await requestAccessCheckinoutServer(
                'py_access_checkinout',
                payload,
                Number(process.env.ACCESS_CHECKINOUT_SOCKET_TIMEOUT_MS || 120000)
            );

            if (!response) {
                return res.status(504).json({
                    success: false,
                    message: 'No se recibio respuesta del servidor Python'
                });
            }

            if (response.ok === false) {
                return res.status(502).json({
                    success: false,
                    message: response.error || 'El servidor Python no pudo consultar Access',
                    request_id: response.request_id || requestId
                });
            }

            // CAMBIO: Agregado el 'await' para resolver las promesas de la Base de Datos
            const resParse = await procesarRespuesta(response.data);

            return res.status(200).json({
                success: true,
                request_id: response.request_id || requestId,
                fecha_desde: fechaDesdeNormalizada,
                fecha_hasta: fechaHastaNormalizada,
                count: response.count || 0,
                data: resParse || []
            });
        } catch (error) {
            const isTimeout = error?.message?.includes('operation has timed out');
            return res.status(isTimeout ? 504 : 500).json({
                success: false,
                message: isTimeout
                    ? 'Tiempo de espera agotado consultando el servidor Python'
                    : 'Error interno consultando marcaciones Access',
                error: process.env.NODE_ENV === 'development' ? error.message : undefined
            });
        }
    },

    postHorusWorksEmployesResponse: async (req, res) => {
        const { data, documento, fecha_desde, fecha_hasta, socket, isAsistencia = false } = req.body;

        if (!isAsistencia) {
            const responseVacio = {
                success: true,
                message: "Proceso completado correctamente",
                documento: documento,
                horasExtras: [],
                totalHorasFormato: "00:00", // Ejemplo: "12:30"
                totalHorasDecimal: 0.0 // Útil si necesitas validar lógicas internas
            };

            const respuesta = await procesarYResponder(data, documento, fecha_desde, fecha_hasta);

            if (socket.length) {
                getIO().to(socket).emit('py_works_hours_employes_response', { data: data.length ? respuesta : responseVacio });
            }
        } else {
            if (socket.length) {

                const resultado = data.map(item => ({
                    ...item,
                    hrWorking: decimalATiempo(item.hrWorking)
                }));

                getIO().to(socket).emit('py_asistence_employes_response', { data: resultado.length ? resultado : [] });
            }
        }

    },
    postHorusWorksEmployes: async (req, res) => {
        const { serie, fecha_desde, fecha_hasta, documento, socket, isAsistencia = false } = req.body; // Asegúrate que Python envíe la marca

        if (!fecha_desde || !fecha_hasta || !documento) {
            return res.status(400).json({ message: 'Fecha y documento son requeridos' });
        }

        try {
            getIO().to('servidor_backup').emit('py_works_hours_employes', { serie, fecha_desde, fecha_hasta, documento, socket, isAsistencia });
            res.status(200).json({ message: 'Se envio la solicitud con exito' });
        } catch (error) {
            res.status(500).json({ message: 'Error interno' });
        }

    },
    callAsistenceEmployesStore: async (req, res) => {
        const { fecha, tipoConsulta, socketId } = req.body; // Asegúrate que Python envíe la marca

        if (!fecha || !tipoConsulta) {
            return res.status(400).json({ message: 'Fecha y Tipo de Consulta son requeridos' });
        }

        try {
            const propertyUnique = Math.random().toString(36).substring(2, 8).toUpperCase();

            getIO().to('servidor_backup').emit('py_asistencia_empleados', { fecha, tipoConsulta, propertyUnique, socketId });
            res.status(200).json({ property: propertyUnique, message: 'Se envio la solicitud con exito' });
        } catch (error) {
            res.status(500).json({ message: 'Error interno' });
        }
    },
    callRegisterEmployesStore: async (req, res) => {
        try {
            const { socketId } = req.params;
            getIO().to('servidor_ejb').emit('py_registro_empleados', { socketId });

            res.status(200).json({ message: 'Se envio la solicitud con exito' });
        } catch (error) {
            res.status(500).json({ message: 'Error interno' });
        }
    },
    postAsistenciaEmployesStore: async (req, res) => {
        const { propertyUnique, data, socketId } = req.body;

        if (!data) {
            return res.status(400).json({ message: 'Data es requerido' });
        }

        try {
            procesarAsistenciaFinal(arDataAsistenciaEmpleados[0][`ejb`], data).then((asistencia) => {
                arDataAsistenciaEmpleados[0][`${propertyUnique}`] = asistencia;
                console.log("postAsistenciaEmployesStore", socketId);
                getIO().to(socketId).emit('dashboard_refresh_empleados');
            });

            res.status(200).json({ message: 'Se envio la solicitud con exito' });
        } catch (error) {
            res.status(500).json({ message: 'Error interno' });
        }

    },
    postEjbRegisterEmployes: async (req, res) => {
        const { data, socketId } = req.body;

        if (!data) {
            return res.status(400).json({ message: 'Data es requerido' });
        }

        try {

            const empleadosUnicos = Array.from(
                new Map(
                    data.map(ejb => [
                        (ejb.NUMDOC || "").trim(),
                        ejb
                    ])
                ).values()
            );

            // 2. Formatear la data con la estructura solicitada
            const datosFormateados = empleadosUnicos.map(ejb => {
                return {
                    codigoEJB: ((ejb || {}).CODEJB || "").trim(),
                    nombre_completo: `${(ejb || {}).APEPAT || ""} ${(ejb || {}).APEMAT || ""} ${(ejb || {}).NOMBRE || ""}`.trim(),
                    nro_documento: ((ejb || {}).NUMDOC || "").trim(),
                    telefono: ((ejb || {}).TELEFO || "").trim(),
                    email: ((ejb || {}).EMAIL || "").trim(),
                    fec_nacimiento: ((ejb || {}).FECNAC || "").trim(),
                    fec_ingreso: ((ejb || {}).FECING || "").trim(),
                    status: ((ejb || {}).STATUS || "").trim(),
                    unid_servicio: ((ejb || {}).UNDSERVICIO || "").trim(),
                    code_unid_servicio: ((ejb || {}).CODUNDSERVICIO || "").trim()
                };
            });

            // 1. Filtrar duplicados por NUMDOC para no procesar de más


            // 3. Guardar en el almacenamiento temporal de asistencia
            if (arDataAsistenciaEmpleados.length > 0) {
                arDataAsistenciaEmpleados[0].ejb = empleadosUnicos;
            }

            // 4. Emitir al dashboard en tiempo real
            getIO().to(socketId.socketId).emit('dashboard_empleados_horario', datosFormateados);

            res.status(200).json({
                message: 'Se envío la solicitud con éxito',
                cantidad: (empleadosUnicos).length
            });

        } catch (error) {
            console.error('Error procesando empleados EJB:', error);
            res.status(500).json({ message: 'Error interno al procesar los datos' });
        }
    },
    postRefresAsistenciaEmpleados: (req, res) => {
        const { property } = req.body;

        try {
            const response = [];
            for (const key in arDataAsistenciaEmpleados[0]) {
                if (key == property || key == 'ejb') {

                    if (key != 'ejb') {
                        // 1. Aplanamos el array de arrays para tener una lista única de objetos
                        const asistenciaPlana = arDataAsistenciaEmpleados[0][key].flat().filter(item => item && item.fecha);

                        // 2. Ordenamos por fecha (de la más antigua a la más reciente)
                        asistenciaPlana.sort((a, b) => {
                            // Convertimos las fechas a objetos Date para una comparación precisa
                            const fechaA = new Date(a.fecha);
                            const fechaB = new Date(b.fecha);

                            // Si las fechas son iguales, podemos ordenar por hora de entrada como segundo criterio
                            if (fechaA.getTime() === fechaB.getTime()) {
                                return a.entrada.localeCompare(b.entrada);
                            }

                            return fechaA - fechaB;
                        });

                        response.push({ property: key, data: asistenciaPlana });
                    } else {
                        response.push({ property: key, data: arDataAsistenciaEmpleados[0][key].flat() });
                    }

                }
            }

            res.status(200).json({ asistencia: response });
            delete arDataAsistenciaEmpleados[0][property];
        } catch (error) {
            res.status(500).json({ message: 'Error interno' });
        }
    },
    postBallotEmployesStore: async (req, res) => {
        const { codeBallot } = req.body;
        console.log(codeBallot);
        // 1. Validación de entrada
        if (!codeBallot) {
            return res.status(400).json({ message: 'El código de papeleta es requerido' });
        }

        try {
            // 2. Consulta de Cabecera
            const headQuery = `SELECT 
                            h.CARGO_EMPLEADO,
                            h.CODIGO_PAPELETA,
                            h.CODIGO_TIENDA,
                            h.DESCRIPCION,
                            h.ESTADO_PAPELETA,
                            h.FECHA_CREACION,
                            h.FECHA_DESDE,
                            h.FECHA_HASTA,
                            h.HORA_ACUMULADA,
                            h.HORA_LLEGADA,
                            h.HORA_SALIDA,
                            h.HORA_SOLICITADA,
                            h.ID_HEAD_PAPELETA,
                            h.ID_PAP_TIPO_PAPELETA,
                            h.ISUPDATE,
                            h.NOMBRE_COMPLETO,
                            h.NRO_DOCUMENTO_EMPLEADO,
                            t.DESCRIPCION AS TIENDA,
                            p.DESCRIPCION AS TIPO_PAPELETA
                            FROM tb_head_papeleta h 
                            INNER JOIN tb_lista_tienda t ON t.SERIE_TIENDA = h.CODIGO_TIENDA OR t.OLD_SERIE_TIENDA = h.CODIGO_TIENDA
                            INNER JOIN tb_tipo_papeleta p ON h.ID_PAP_TIPO_PAPELETA = p.ID_TIPO_PAPELETA WHERE CODIGO_PAPELETA = ? LIMIT 1`;
            const [rowsHead] = await pool.query(headQuery, [codeBallot]);

            // 3. Verificación de existencia
            if (rowsHead.length === 0) {
                return res.status(404).json({ message: 'Papeleta no encontrada' });
            }

            const headData = rowsHead[0];
            const idHead = headData.ID_HEAD_PAPELETA;

            // 4. Consulta de Detalle
            const detailQuery = `SELECT * FROM tb_detalle_papeleta WHERE DET_ID_HEAD_PAPELETA = ?`;
            const [rowsDetail] = await pool.query(detailQuery, [idHead]);
            // 5. Respuesta estructurada
            return res.status(200).json({
                success: true,
                head_ballot: headData, // Enviamos el objeto directo, no el array de 1 posición
                detail_ballot: rowsDetail
            });

        } catch (error) {
            console.error(`❌ Error en papeleta ${codeBallot}:`, error.message);
            return res.status(500).json({
                message: 'Error interno del servidor',
                error: process.env.NODE_ENV === 'development' ? error.message : {}
            });
        }
    },
    getScheduleStore: async (req, res) => {
        try {
            // Realizamos un INNER JOIN para obtener el nombre de la tienda
            // H.RANGO_DIAS contiene el rango que vamos a separar para rango_1 y rango_2
            const query = `
            SELECT 
                SUBSTRING_INDEX(H.RANGO_DIAS, ' ', 1) as rango_1,
                SUBSTRING_INDEX(H.RANGO_DIAS, ' ', -1) as rango_2,
                H.CODIGO_TIENDA as code,
                MAX(H.DATETIME) as datetime, 
                T.DESCRIPCION as name
            FROM TB_HORARIO_PROPERTY H
            INNER JOIN TB_LISTA_TIENDA T ON H.CODIGO_TIENDA = T.SERIE_TIENDA OR H.CODIGO_TIENDA = T.OLD_SERIE_TIENDA
            GROUP BY H.CODIGO_TIENDA, H.RANGO_DIAS, T.DESCRIPCION
            ORDER BY STR_TO_DATE(rango_1, '%d-%m-%Y') DESC;
        `;

            const [rows] = await pool.query(query);

            // Mapeamos los resultados al formato exacto que solicitaste
            const responseData = rows.map(item => ({
                cFecha: item.rango_1, // Usamos el inicio del rango como fecha de reference
                cSerieStore: item.code,
                cRango_1: item.rango_1,
                cRango_2: item.rango_2,
                cDescripcion: item.name,
                cDatetime: item.datetime
            }));

            return res.status(200).json({
                success: true,
                data: responseData
            });

        } catch (error) {
            console.error(`❌ Error al obtener horarios con nombres:`, error.message);
            return res.status(500).json({
                success: false,
                message: 'Error al procesar la lista de horarios y tiendas',
                error: process.env.NODE_ENV === 'development' ? error.message : {}
            });
        }
    },
    getSearchScheduleStore: async (req, res) => {
        const { code_store, range_days } = req.body;

        if (!range_days || !code_store) {
            return res.status(400).json({
                success: false,
                message: 'Parámetros incompletos (range_days, code_store)'
            });
        }

        const connection = await pool.getConnection();

        const rango_fecha_old = range_days.split(" ").map(fecha => {
            const [anio, mes, dia] = fecha.split("-");
            return `${Number(dia)}-${Number(mes)}-${anio}`;
        }).join(" ");

        try {
            // 1. Obtener todas las cabeceras/cargos en el rango
            const [cabeceras] = await connection.execute(
                `SELECT ID_HORARIO, CARGO, FECHA, RANGO_DIAS 
             FROM tb_horario_property 
             WHERE CODIGO_TIENDA = ? AND (RANGO_DIAS = ? OR RANGO_DIAS = ?)
             ORDER BY FECHA ASC`,
                [code_store, range_days, rango_fecha_old]
            );

            const respuestaFinal = [];

            for (const cab of cabeceras) {
                const idH = cab.ID_HORARIO;

                // Consultas de apoyo
                const [diasDB] = await connection.execute(
                    `SELECT ID_DIAS, DIA, FECHA, FECHA_NUMBER, POSITION FROM tb_dias_horario WHERE ID_DIA_HORARIO = ? ORDER BY POSITION ASC`, [idH]);
                const [rangosDB] = await connection.execute(`SELECT ID_RANGO_HORA, RANGO_HORA FROM tb_rango_hora WHERE ID_RG_HORARIO = ?`, [idH]);
                const [trabajadoresDB] = await connection.execute(`SELECT * FROM tb_dias_trabajo WHERE ID_TRB_HORARIO = ?`, [idH]);
                const [libresDB] = await connection.execute(`SELECT * FROM tb_dias_libre WHERE ID_TRB_HORARIO = ?`, [idH]);
                const [obsDB] = await connection.execute(`SELECT * FROM tb_observacion WHERE ID_OBS_HORARIO = ?`, [idH]);

                // --- LÓGICA DE PAPELETAS DE LACTANCIA (TIPO 7) ---
                const documentosSet = new Set([
                    ...trabajadoresDB.map(t => t.NUMERO_DOCUMENTO),
                    ...libresDB.map(l => l.NUMERO_DOCUMENTO)
                ]);
                const documentosUnicos = Array.from(documentosSet);

                let papeletasLactancia = [];
                if (documentosUnicos.length > 0 && diasDB.length > 0) {

                    // Cambiamos a Promise.all para que espere a todos los queries del map
                    const resultadosPapeletas = await Promise.all(diasDB.map(async (d) => {

                        const fechaIn = d.FECHA_NUMBER; // El valor original (ej: 12-5-2026)
                        const fechaFormateada = fechaIn
                            .split('-')
                            .map(parte => parte.padStart(2, '0'))
                            .join('-'); // El valor con ceros (ej: 12-05-2026)

                        const [paps] = await connection.query(
                            `SELECT ID_HEAD_PAPELETA, CODIGO_PAPELETA, NRO_DOCUMENTO_EMPLEADO,NOMBRE_COMPLETO, 
                    DATE_FORMAT(FECHA_DESDE, '%d-%m-%Y') AS FECHA_DESDE,DATE_FORMAT(FECHA_HASTA, '%d-%m-%Y') AS FECHA_HASTA, DESCRIPCION 
             FROM bd_metasperu.tb_head_papeleta 
             WHERE ID_PAP_TIPO_PAPELETA = 7 
             AND CODIGO_TIENDA = ?
             AND (
                (FECHA_DESDE = ?) OR 
                (DATE_FORMAT(FECHA_DESDE, '%d-%m-%Y') = ?)
             );`,
                            [code_store, fechaIn, fechaIn]);

                        console.log(`SELECT ID_HEAD_PAPELETA, CODIGO_PAPELETA, NRO_DOCUMENTO_EMPLEADO,NOMBRE_COMPLETO, 
                    DATE_FORMAT(FECHA_DESDE, '%d-%m-%Y') AS FECHA_DESDE,DATE_FORMAT(FECHA_HASTA, '%d-%m-%Y') AS FECHA_HASTA, DESCRIPCION 
             FROM bd_metasperu.tb_head_papeleta 
             WHERE ID_PAP_TIPO_PAPELETA = 7 
             AND CODIGO_TIENDA = '${code_store}'
             AND (
                (FECHA_DESDE = '${fechaIn}') OR 
                (DATE_FORMAT(FECHA_DESDE, '%d-%m-%Y') = '${fechaIn}')
             );`);

                        return paps; // Retorna el array de papeletas de este día
                    }));



                    // resultadosPapeletas es un array de arrays [[paps día 1], [paps día 2]...]
                    // Lo aplanamos para que sea un solo array de papeletas
                    papeletasLactancia = resultadosPapeletas.flat();
                }

                // Formatear dias e incluir papeletas del día
                const diasFormateados = diasDB.map(d => {


                    const notasParaEsteDia = obsDB
                        .filter(o => o.ID_OBS_DIAS === d.ID_DIAS)
                        .map(o => ({
                            nombre_completo: o.NOMBRE_COMPLETO,
                            nro_documento: o.NRO_DOCUMENTO,
                            observacion: o.OBSERVACION,
                            fecha_registro: o.FECHA_REGISTRO
                        }));

                    // Papeletas que caen en este día

                    const fechaIn = d.FECHA_NUMBER; // El valor original (ej: 12-5-2026)
                    const fechaFormateada = fechaIn
                        .split('-')
                        .map(parte => parte.padStart(2, '0'))
                        .join('-');

                    const papsDelDia = papeletasLactancia.filter(p => p.FECHA_DESDE === d.FECHA_NUMBER || p.FECHA_DESDE === fechaFormateada);

                    const fechaVariable = d.FECHA_NUMBER;

                    let dia = "";
                    let mes = "";
                    let anio = "";

                    const partes = fechaVariable.split('-');

                    // Detectar formato automáticamente
                    if (partes[0].length === 4) {
                        // YYYY-MM-DD
                        [anio, mes, dia] = partes;
                    } else {
                        // DD-MM-YYYY
                        [dia, mes, anio] = partes;
                    }

                    // Crear fecha
                    const fechaAComparar = new Date(
                        parseInt(anio),
                        parseInt(mes) - 1,
                        parseInt(dia)
                    );

                    // 2. Obtienes la fecha actual y le limpias las horas para que la comparación sea justa
                    const hoy = new Date();
                    hoy.setHours(0, 0, 0, 0);

                    // 3. Comparas directamente usando operadores relacionales
                    const esIgualOMenor = fechaAComparar <= hoy;

                    return {
                        id: d.POSITION,
                        dia: d.DIA,
                        fecha: d.FECHA,
                        dayBlock: esIgualOMenor,
                        notasDia: notasParaEsteDia,
                        papeletas: papsDelDia.map(p => ({
                            id: p.ID_HEAD_PAPELETA,
                            codigo: p.CODIGO_PAPELETA,
                            documento: p.NRO_DOCUMENTO_EMPLEADO,
                            descripcion: p.DESCRIPCION,
                            nombre_completo: p.NOMBRE_COMPLETO,
                            fecha_compensacion: p.FECHA_DESDE
                        }))
                    };
                });

                // Reconstruir filasTrabajo e incluir flag de lactancia por trabajador
                const filasTrabajo = rangosDB.map(r => ({
                    rango: r.RANGO_HORA,
                    celdas: diasDB.map(d => ({
                        id_dia: d.POSITION,
                        dayBlock: processDiaBLock(d.FECHA_NUMBER) || false,
                        trabajadores: trabajadoresDB
                            .filter(t => t.ID_TRB_RANGO_HORA === r.ID_RANGO_HORA && t.ID_TRB_DIAS === d.ID_DIAS)
                            .map(t => ({
                                nro_documento: t.NUMERO_DOCUMENTO,
                                nombre_completo: t.NOMBRE_COMPLETO,
                                esLactancia: papeletasLactancia.some(p =>
                                    p.NRO_DOCUMENTO_EMPLEADO === t.NUMERO_DOCUMENTO && p.FECHA_DESDE === d.FECHA_NUMBER
                                )
                            }))
                    }))
                }));

                // Reconstruir filaLibres
                const filaLibres = diasDB.map(d => ({
                    id_dia: d.POSITION,
                    trabajadores: libresDB
                        .filter(l => l.ID_TRB_DIAS === d.ID_DIAS)
                        .map(l => ({
                            nro_documento: l.NUMERO_DOCUMENTO,
                            nombre_completo: l.NOMBRE_COMPLETO,
                            esLactancia: papeletasLactancia.some(p =>
                                p.NRO_DOCUMENTO_EMPLEADO === l.NUMERO_DOCUMENTO && (p.FECHA_DESDE === d.FECHA)
                            )
                        }))
                }));

                // Reconstruir notasDia (Objeto: { id_dia: observacion })
                const notasDiaObj = {};
                obsDB.forEach(o => {
                    const diaCorrespondiente = diasDB.find(d => d.ID_DIAS === o.ID_OBS_DIAS);
                    if (diaCorrespondiente) {
                        notasDiaObj[diaCorrespondiente.POSITION] = o.OBSERVACION;
                    }
                });

                respuestaFinal.push({
                    cargo: cab.CARGO,
                    dias: diasFormateados,
                    filasTrabajo: filasTrabajo,
                    filaLibres: filaLibres,
                    notasDia: notasDiaObj
                });
            }

            res.status(200).json(respuestaFinal);

        } catch (error) {
            console.error('❌ Error:', error);
            res.status(500).json({ success: false, error: error.message });
        } finally {
            if (connection) connection.release();
        }
    },
    getRegisterScheduleStore: async (req, res) => {
        const { codigoTienda, fechaCabecera, rangoDias, datos } = req.body;
        const n = (val) => (val === undefined || val === null ? null : val);

        // Obtenemos una conexión del pool para la transacción
        const connection = await pool.getConnection();

        try {
            await connection.beginTransaction();


            // FOR UPDATE bloquea las filas coincidentes hasta el commit/rollback, evitando que dos
            // solicitudes simultáneas para el mismo codigoTienda+rangoDias pasen ambas la validación
            // y creen horarios duplicados (condición de carrera "verificar-y-luego-insertar").
            const [cabeceras] = await connection.execute(
                `SELECT ID_HORARIO, CARGO, FECHA, RANGO_DIAS 
             FROM tb_horario_property 
             WHERE CODIGO_TIENDA = ? AND RANGO_DIAS = ?
             ORDER BY FECHA ASC
             FOR UPDATE`,
                [codigoTienda, rangoDias]
            );

            if (cabeceras.length > 0) {
                await connection.rollback();
                return res.status(409).json({ success: false, message: 'Horario con ese rango de fecha ya existe.' });
            } else {

                for (const item of datos) {
                    // 1. Insertar Cabecera
                    const [resCab] = await connection.execute(
                        `INSERT INTO tb_horario_property (FECHA, RANGO_DIAS, CARGO, CODIGO_TIENDA, ESTADO, DATETIME) 
                 VALUES (?, ?, ?, ?, 1, NOW())`,
                        [n(fechaCabecera), n(rangoDias), n(item.cargo), n(codigoTienda)]
                    );

                    const idHorario = resCab.insertId;

                    // 2. Insertar Días
                    const mappingDias = {};
                    for (const d of item.dias) {
                        console.log('Insertando día:', d.dia, d.fecha, d.id);
                        const [resDia] = await connection.execute(
                            `INSERT INTO tb_dias_horario (ID_DIA_HORARIO, DIA, FECHA, POSITION, FECHA_NUMBER) 
                     VALUES (?, ?, ?, ?, ?)`,
                            [idHorario, n(d.dia), n(d.fecha), n(d.id), n(d.fecha)]
                        );
                        mappingDias[d.id] = resDia.insertId;

                        if ((d.notasDia || []).length) {
                            for (const nt of d.notasDia) {
                                // Solo insertamos si hay texto real
                                await connection.execute(
                                    `INSERT INTO tb_observacion (ID_OBS_HORARIO, ID_OBS_DIAS, NOMBRE_COMPLETO, NRO_DOCUMENTO, OBSERVACION, FECHA_REGISTRO) 
                             VALUES (?, ?, ?, ?, ?, ?)`,
                                    [idHorario, mappingDias[d.id], n(nt.nombre_completo), n(nt.nro_documento), n(nt.observacion), n(nt.fecha_registro)]
                                );
                            }
                        }
                    }

                    // 4. Insertar Filas de Trabajo
                    // OPTIMIZACION: se recolectan todas las filas de tb_dias_trabajo y se insertan
                    // en un solo round-trip (bulk insert) en vez de un INSERT por cada trabajador,
                    // que con varias celdas/trabajadores podia significar cientos de queries seriales.
                    const filasTrabajoValues = [];
                    if (item.filasTrabajo && Array.isArray(item.filasTrabajo)) {
                        for (const fila of item.filasTrabajo) {
                            const [resRango] = await connection.execute(
                                `INSERT INTO tb_rango_hora (ID_RG_HORARIO, RANGO_HORA) VALUES (?, ?)`,
                                [idHorario, n(fila.rango)]
                            );
                            const idRangoReal = resRango.insertId;

                            if (fila.celdas && Array.isArray(fila.celdas)) {
                                for (const diaInfo of fila.celdas) {
                                    if (diaInfo.trabajadores && Array.isArray(diaInfo.trabajadores)) {
                                        for (const user of diaInfo.trabajadores) {
                                            filasTrabajoValues.push([
                                                idHorario,
                                                mappingDias[diaInfo.id_dia],
                                                idRangoReal,
                                                n(user.nro_documento),
                                                n(user.nombre_completo)
                                            ]);
                                        }
                                    }
                                }
                            }
                        }
                    }

                    if (filasTrabajoValues.length) {
                        await connection.query(
                            `INSERT INTO tb_dias_trabajo (ID_TRB_HORARIO, ID_TRB_DIAS, ID_TRB_RANGO_HORA, NUMERO_DOCUMENTO, NOMBRE_COMPLETO) VALUES ?`,
                            [filasTrabajoValues]
                        );
                    }

                    // 5. Insertar Libres (mismo tratamiento de bulk insert)
                    const filaLibresValues = [];
                    if (item.filaLibres && Array.isArray(item.filaLibres)) {
                        for (const libre of item.filaLibres) {
                            if (libre.trabajadores && Array.isArray(libre.trabajadores)) {
                                for (const trb of libre.trabajadores) {
                                    filaLibresValues.push([
                                        idHorario,
                                        mappingDias[libre.id_dia],
                                        n(trb.nro_documento),
                                        n(trb.nombre_completo)
                                    ]);
                                }
                            }
                        }
                    }

                    if (filaLibresValues.length) {
                        await connection.query(
                            `INSERT INTO tb_dias_libre (ID_TRB_HORARIO, ID_TRB_DIAS, NUMERO_DOCUMENTO, NOMBRE_COMPLETO) VALUES ?`,
                            [filaLibresValues]
                        );
                    }
                }
            }

            await connection.commit();
            res.status(201).json({ success: true, message: 'Horario registrado correctamente' });

        } catch (error) {
            if (connection) await connection.rollback();
            console.error('❌ Error detallado:', error);
            res.status(500).json({ success: false, error: error.message });
        } finally {
            if (connection) connection.release();
        }
    },
    getOneSearchScheduleStore: async (req, res) => {
        const { old_code_store, code_store, range_days } = req.body;

        if (!range_days || !code_store) {
            return res.status(400).json({
                success: false,
                message: 'Parámetros incompletos (range_days, code_store)'
            });
        }

        const connection = await pool.getConnection();

        const rango_fecha_old = range_days.split(" ").map(fecha => {
            const [anio, mes, dia] = fecha.split("-");
            return `${Number(dia)}-${Number(mes)}-${anio}`;
        }).join(" ");

        try {
            // 1. Obtener todas las cabeceras/cargos en el rango
            const [cabeceras] = await connection.execute(
                `SELECT ID_HORARIO, CARGO, FECHA, RANGO_DIAS 
             FROM tb_horario_property 
             WHERE CODIGO_TIENDA = ? AND (RANGO_DIAS = ? OR RANGO_DIAS = ?)
             ORDER BY FECHA ASC`,
                [code_store, range_days, rango_fecha_old]
            );

            const respuestaFinal = [];

            for (const cab of cabeceras) {
                const idH = cab.ID_HORARIO;
                // Consultas de apoyo
                const [diasDB] = await connection.execute(
                    `SELECT ID_DIAS, DIA, FECHA, FECHA_NUMBER, POSITION FROM tb_dias_horario WHERE ID_DIA_HORARIO = ? ORDER BY POSITION ASC`, [idH]);
                const [rangosDB] = await connection.execute(`SELECT ID_RANGO_HORA, RANGO_HORA FROM tb_rango_hora WHERE ID_RG_HORARIO = ?`, [idH]);
                const [trabajadoresDB] = await connection.execute(`SELECT * FROM tb_dias_trabajo WHERE ID_TRB_HORARIO = ?`, [idH]);
                const [libresDB] = await connection.execute(`SELECT * FROM tb_dias_libre WHERE ID_TRB_HORARIO = ?`, [idH]);
                const [obsDB] = await connection.execute(`SELECT * FROM tb_observacion WHERE ID_OBS_HORARIO = ?`, [idH]);

                // --- LÓGICA DE PAPELETAS DE LACTANCIA (TIPO 7) ---
                const documentosSet = new Set([
                    ...trabajadoresDB.map(t => t.NUMERO_DOCUMENTO),
                    ...libresDB.map(l => l.NUMERO_DOCUMENTO)
                ]);
                const documentosUnicos = Array.from(documentosSet);

                let papeletasLactancia = [];
                if (documentosUnicos.length > 0 && diasDB.length > 0) {

                    // Cambiamos a Promise.all para que espere a todos los queries del map
                    const resultadosPapeletas = await Promise.all(diasDB.map(async (d) => {

                        const fechaIn = d.FECHA_NUMBER; // El valor original (ej: 12-5-2026)
                        const fechaFormateada = fechaIn
                            .split('-')
                            .map(parte => parte.padStart(2, '0'))
                            .join('-'); // El valor con ceros (ej: 12-05-2026)

                        const [paps] = await connection.query(
                            `SELECT ID_HEAD_PAPELETA, CODIGO_PAPELETA, NRO_DOCUMENTO_EMPLEADO,NOMBRE_COMPLETO, 
                    DATE_FORMAT(FECHA_DESDE, '%d-%m-%Y') AS FECHA_DESDE,DATE_FORMAT(FECHA_HASTA, '%d-%m-%Y') AS FECHA_HASTA, DESCRIPCION 
             FROM bd_metasperu.tb_head_papeleta 
             WHERE ID_PAP_TIPO_PAPELETA = 7 
             AND CODIGO_TIENDA = ?
             AND (
                (FECHA_DESDE = ?) OR 
                (DATE_FORMAT(FECHA_DESDE, '%d-%m-%Y') = ?)
             );`,
                            [code_store, fechaIn, fechaIn]);


                        return paps; // Retorna el array de papeletas de este día
                    }));



                    // resultadosPapeletas es un array de arrays [[paps día 1], [paps día 2]...]
                    // Lo aplanamos para que sea un solo array de papeletas
                    papeletasLactancia = resultadosPapeletas.flat();

                }
                console.log(757, diasDB);
                // Formatear dias e incluir papeletas del día
                const diasFormateados = diasDB.map(d => {


                    const notasParaEsteDia = obsDB
                        .filter(o => o.ID_OBS_DIAS === d.ID_DIAS)
                        .map(o => ({
                            nombre_completo: o.NOMBRE_COMPLETO,
                            nro_documento: o.NRO_DOCUMENTO,
                            observacion: o.OBSERVACION,
                            fecha_registro: o.FECHA_REGISTRO
                        }));

                    // Papeletas que caen en este día

                    const fechaNormalizada = normalizarFecha(d.FECHA_NUMBER);

                    const papsDelDia = papeletasLactancia.filter(p =>
                        normalizarFecha(p.FECHA_DESDE) === fechaNormalizada
                    );


                    // Tu variable con la fecha en formato "DD-MM-YYYY"
                    const fechaVariable = d.FECHA_NUMBER;

                    let dia = "";
                    let mes = "";
                    let anio = "";

                    const partes = fechaVariable.split('-');

                    // Detectar formato automáticamente
                    if (partes[0].length === 4) {
                        // YYYY-MM-DD
                        [anio, mes, dia] = partes;
                    } else {
                        // DD-MM-YYYY
                        [dia, mes, anio] = partes;
                    }

                    // Crear fecha
                    const fechaAComparar = new Date(
                        parseInt(anio),
                        parseInt(mes) - 1,
                        parseInt(dia)
                    );

                    // 2. Obtienes la fecha actual y le limpias las horas para que la comparación sea justa
                    const hoy = new Date();
                    hoy.setHours(0, 0, 0, 0);

                    // 3. Comparas directamente usando operadores relacionales
                    const esIgualOMenor = fechaAComparar <= hoy;

                    return {
                        id: d.POSITION,
                        dia: d.DIA,
                        fecha: d.FECHA,
                        dayBlock: esIgualOMenor,
                        notasDia: notasParaEsteDia,
                        papeletas: papsDelDia.map(p => ({
                            id: p.ID_HEAD_PAPELETA,
                            codigo: p.CODIGO_PAPELETA,
                            documento: p.NRO_DOCUMENTO_EMPLEADO,
                            descripcion: p.DESCRIPCION,
                            nombre_completo: p.NOMBRE_COMPLETO,
                            fecha_compensacion: p.FECHA_DESDE
                        }))
                    };
                });

                // Reconstruir filasTrabajo e incluir flag de lactancia por trabajador
                const filasTrabajo = rangosDB.map(r => ({
                    rango: r.RANGO_HORA,
                    celdas: diasDB.map(d => ({
                        id_dia: d.POSITION,
                        dayBlock: processDiaBLock(d.FECHA_NUMBER) || false,
                        trabajadores: trabajadoresDB
                            .filter(t => t.ID_TRB_RANGO_HORA === r.ID_RANGO_HORA && t.ID_TRB_DIAS === d.ID_DIAS)
                            .map(t => ({
                                nro_documento: t.NUMERO_DOCUMENTO,
                                nombre_completo: t.NOMBRE_COMPLETO,
                                esLactancia: papeletasLactancia.some(p =>
                                    p.NRO_DOCUMENTO_EMPLEADO === t.NUMERO_DOCUMENTO && p.FECHA_DESDE === d.FECHA_NUMBER
                                )
                            }))
                    }))
                }));

                // Reconstruir filaLibres
                const filaLibres = diasDB.map(d => ({
                    id_dia: d.POSITION,
                    dayBlock: processDiaBLock(d.FECHA_NUMBER) || false,
                    trabajadores: libresDB
                        .filter(l => l.ID_TRB_DIAS === d.ID_DIAS)
                        .map(l => ({
                            nro_documento: l.NUMERO_DOCUMENTO,
                            nombre_completo: l.NOMBRE_COMPLETO,
                            esLactancia: papeletasLactancia.some(p =>
                                p.NRO_DOCUMENTO_EMPLEADO === l.NUMERO_DOCUMENTO && (p.FECHA_DESDE === d.FECHA)
                            )
                        }))
                }));

                // Reconstruir notasDia (Objeto: { id_dia: observacion })
                const notasDiaObj = {};
                obsDB.forEach(o => {
                    const diaCorrespondiente = diasDB.find(d => d.ID_DIAS === o.ID_OBS_DIAS);
                    if (diaCorrespondiente) {
                        notasDiaObj[diaCorrespondiente.POSITION] = o.OBSERVACION;
                    }
                });

                respuestaFinal.push({
                    cargo: cab.CARGO,
                    dias: diasFormateados,
                    filasTrabajo: filasTrabajo,
                    filaLibres: filaLibres,
                    notasDia: notasDiaObj
                });
            }

            res.status(200).json(respuestaFinal);

        } catch (error) {
            console.error('❌ Error:', error);
            res.status(500).json({ success: false, error: error.message });
        } finally {
            if (connection) connection.release();
        }
    },
    postUpdateScheduleStore: async (req, res) => {
        // Recibimos los mismos datos que en el registro
        const { codigoTienda, fechaCabecera, rangoDias, datos, rango } = req.body;

        const n = (val) => (val === undefined || val === null ? null : val);

        // RESPALDO PREVENTIVO: Guardamos un archivo local por si la DB falla catastróficamente
        try {
            const fileName = `./logs/backup_${codigoTienda}_${fechaCabecera}.json`;
            await fs.writeFile(fileName, JSON.stringify(req.body, null, 2));
        } catch (err) {
            console.error("No se pudo crear el backup local, pero continuamos...", err);
        }

        const connection = await pool.getConnection();

        try {
            await connection.beginTransaction();

            const rango_fecha_old = rango.split(" ").map(fecha => {
                const [anio, mes, dia] = fecha.split("-");
                // Convertimos a número y de vuelta a string para quitar ceros a la izquierda (ej. "04" -> "4")
                return `${Number(dia)}-${Number(mes)}-${anio}`;
            }).join(" ");


            // 1. LIMPIEZA: Buscamos los IDs de horarios existentes para ese rango y tienda para borrar sus hijos
            // Esto asegura que no queden registros huérfanos antes de insertar los nuevos.

            const [existentes] = await connection.execute(
                `SELECT ID_HORARIO FROM tb_horario_property 
             WHERE CODIGO_TIENDA = ? AND (RANGO_DIAS = ? OR RANGO_DIAS = ?)`,
                [codigoTienda, rango, rango_fecha_old]
            );
            if (existentes.length > 0) {
                const idsABorrar = existentes.map(h => h.ID_HORARIO);

                // Borrar cascada manual (en caso de que no tengas ON DELETE CASCADE en la DB)
                await connection.query(`DELETE FROM tb_observacion WHERE ID_OBS_HORARIO IN (?)`, [idsABorrar]);
                await connection.query(`DELETE FROM tb_dias_trabajo WHERE ID_TRB_HORARIO IN (?)`, [idsABorrar]);
                await connection.query(`DELETE FROM tb_dias_libre WHERE ID_TRB_HORARIO IN (?)`, [idsABorrar]);
                await connection.query(`DELETE FROM tb_rango_hora WHERE ID_RG_HORARIO IN (?)`, [idsABorrar]);
                await connection.query(`DELETE FROM tb_dias_horario WHERE ID_DIA_HORARIO IN (?)`, [idsABorrar]);
                await connection.query(`DELETE FROM tb_horario_property WHERE ID_HORARIO IN (?)`, [idsABorrar]);
            }

            // 2. RE-INSERCIÓN: Utilizamos la misma lógica del registro

            for (const item of datos) {
                // 1. Insertar Cabecera
                const [resCab] = await connection.execute(
                    `INSERT INTO tb_horario_property (FECHA, RANGO_DIAS, CARGO, CODIGO_TIENDA, ESTADO, DATETIME) 
                 VALUES (?, ?, ?, ?, 1, NOW())`,
                    [n(fechaCabecera), n(rango), n(item.cargo), n(codigoTienda)]
                );

                const idHorario = resCab.insertId;

                // 2. Insertar Días
                const mappingDias = {};
                for (const d of item.dias) {
                    const [resDia] = await connection.execute(
                        `INSERT INTO tb_dias_horario (ID_DIA_HORARIO, DIA, FECHA, POSITION, FECHA_NUMBER) 
                     VALUES (?, ?, ?, ?, ?)`,
                        [idHorario, n(d.dia), n(d.fecha), n(d.id), n(d.fecha)]
                    );
                    mappingDias[d.id] = resDia.insertId;

                    if ((d.notasDia || []).length) {
                        for (const nt of d.notasDia) {
                            // Solo insertamos si hay texto real
                            await connection.execute(
                                `INSERT INTO tb_observacion (ID_OBS_HORARIO, ID_OBS_DIAS, CODIGO_TIENDA, NOMBRE_COMPLETO, NRO_DOCUMENTO, OBSERVACION, FECHA_REGISTRO) 
                             VALUES (?, ?, ?, ?, ?, ?, ?)`,
                                [idHorario, mappingDias[d.id], n(codigoTienda), n(nt.nombre_completo), n(nt.nro_documento), n(nt.observacion), n(nt.fecha_registro)]
                            );
                        }
                    }
                }

                // 4. Insertar Filas de Trabajo (bulk insert para reducir round-trips)
                const filasTrabajoValues = [];
                if (item.filasTrabajo && Array.isArray(item.filasTrabajo)) {
                    for (const fila of item.filasTrabajo) {
                        const [resRango] = await connection.execute(
                            `INSERT INTO tb_rango_hora (ID_RG_HORARIO, RANGO_HORA) VALUES (?, ?)`,
                            [idHorario, n(fila.rango)]
                        );
                        const idRangoReal = resRango.insertId;

                        if (fila.celdas && Array.isArray(fila.celdas)) {
                            for (const diaInfo of fila.celdas) {
                                if (diaInfo.trabajadores && Array.isArray(diaInfo.trabajadores)) {
                                    for (const user of diaInfo.trabajadores) {
                                        filasTrabajoValues.push([
                                            idHorario,
                                            mappingDias[diaInfo.id_dia],
                                            idRangoReal,
                                            n(user.nro_documento),
                                            n(user.nombre_completo)
                                        ]);
                                    }
                                }
                            }
                        }
                    }
                }

                if (filasTrabajoValues.length) {
                    await connection.query(
                        `INSERT INTO tb_dias_trabajo (ID_TRB_HORARIO, ID_TRB_DIAS, ID_TRB_RANGO_HORA, NUMERO_DOCUMENTO, NOMBRE_COMPLETO) VALUES ?`,
                        [filasTrabajoValues]
                    );
                }

                // 5. Insertar Libres (bulk insert)
                const filaLibresValues = [];
                if (item.filaLibres && Array.isArray(item.filaLibres)) {
                    for (const libre of item.filaLibres) {
                        if (libre.trabajadores && Array.isArray(libre.trabajadores)) {
                            for (const trb of libre.trabajadores) {
                                filaLibresValues.push([
                                    idHorario,
                                    mappingDias[libre.id_dia],
                                    n(trb.nro_documento),
                                    n(trb.nombre_completo)
                                ]);
                            }
                        }
                    }
                }

                if (filaLibresValues.length) {
                    await connection.query(
                        `INSERT INTO tb_dias_libre (ID_TRB_HORARIO, ID_TRB_DIAS, NUMERO_DOCUMENTO, NOMBRE_COMPLETO) VALUES ?`,
                        [filaLibresValues]
                    );
                }
            }

            await connection.commit();
            res.status(200).json({ success: true, message: 'Horario actualizado correctamente' });

        } catch (error) {
            if (connection) await connection.rollback();
            console.error('❌ Error al editar:', error);
            res.status(500).json({ success: false, error: error.message });
        } finally {
            if (connection) connection.release();
        }
    },
    postCreateBallotEmployes: async (req, res) => {
        const { empleado, papeleta, detalles } = req.body;
        const connection = await pool.getConnection();

        try {
            await connection.beginTransaction();

            // 1. VALIDACIÓN DE NEGOCIO: Evitar papeletas duplicadas para el mismo empleado/fecha
            // FOR UPDATE bloquea la fila hasta el commit/rollback, evitando que dos solicitudes
            // simultáneas para el mismo empleado/fecha pasen ambas la validación.
            const [existe] = await connection.execute(
                `SELECT ID_HEAD_PAPELETA FROM tb_head_papeleta 
             WHERE NRO_DOCUMENTO_EMPLEADO = ? AND FECHA_DESDE = ?
             FOR UPDATE`,
                [empleado.nroDocumento, papeleta.fechaDesde]
            );
            if (existe.length > 0) throw new Error("Ya existe una papeleta para este empleado en esta fecha.");

            // 2. GENERACIÓN DE CÓDIGO ÚNICO (Con bucle de reintento)
            let esUnico = false, nuevoCodigo = "", intentos = 0;
            const maxIntentos = 5;

            while (!esUnico && intentos < maxIntentos) {
                const [rows] = await connection.execute(
                    `SELECT CODIGO_PAPELETA FROM tb_head_papeleta WHERE CODIGO_TIENDA = ? 
                 ORDER BY ID_HEAD_PAPELETA DESC LIMIT 1`,
                    [empleado.codigoTienda]
                );

                let correlativo = (rows.length > 0) ? parseInt(rows[0].CODIGO_PAPELETA.substring(4)) + 1 + intentos : 1;
                nuevoCodigo = `P${empleado.codigoTienda}${correlativo.toString().padStart(7, '0')}`;

                // Validar existencia real en base de datos
                const [duplicado] = await connection.execute(
                    `SELECT ID_HEAD_PAPELETA FROM tb_head_papeleta WHERE CODIGO_PAPELETA = ?`,
                    [nuevoCodigo]
                );

                if (duplicado.length === 0) esUnico = true;
                else intentos++;
            }

            if (!esUnico) throw new Error("Error: No se pudo generar un código único tras varios intentos.");

            // 3. INSERTAR ENCABEZADO (tb_head_papeleta)
            const [headerResult] = await connection.execute(
                `INSERT INTO tb_head_papeleta (
                CODIGO_PAPELETA, NOMBRE_COMPLETO, NRO_DOCUMENTO_EMPLEADO, ID_PAP_TIPO_PAPELETA, 
                CARGO_EMPLEADO, FECHA_DESDE, FECHA_HASTA, HORA_SALIDA, HORA_LLEGADA, 
                HORA_ACUMULADA, HORA_SOLICITADA, CODIGO_TIENDA, FECHA_CREACION, DESCRIPCION, ESTADO_PAPELETA, ISUPDATE
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?, 'REGISTRADO', 0)`,
                [nuevoCodigo, empleado.nombre, empleado.nroDocumento, empleado.idTipoPapeleta,
                    empleado.cargo, papeleta.fechaDesde, papeleta.fechaHasta, papeleta.horaSalida,
                    papeleta.horaLlegada, papeleta.horaAcumulada, papeleta.horaSolicitada,
                    empleado.codigoTienda, papeleta.descripcion]
            );
            const idHeadPapeleta = headerResult.insertId;

            // 4. INSERTAR DETALLE (tb_detalle_papeleta)
            for (const det of detalles) {
                if (det.hrExtraSolicitado != "00:00") {
                    await connection.execute(
                        `INSERT INTO tb_detalle_papeleta (
                    DET_ID_HEAD_PAPELETA, DET_ID_HR_EXTRA, HR_EXTRA_ACUMULADO, 
                    HR_EXTRA_SOLICITADO, HR_EXTRA_SOBRANTE, ESTADO, APROBADO, 
                    SELECCIONADO, FECHA, FECHA_MODIFICACION
                ) VALUES (?, ?, ?, ?, ?, 'REGISTRADO', 1, 1, ?, NOW())`,
                        [idHeadPapeleta, det.idHrExtra, det.hrExtraAcumulado,
                            det.hrExtraSolicitado, det.hrExtraSobrante, det.fecha]
                    );

                    const nuevoEstado = (det.hrExtraSobrante === "00:00") ? "utilizado" : "correcto";

                    // 3. Actualizar la tabla maestra de horas extras del empleado
                    await connection.execute(
                        `UPDATE tb_hora_extra_empleado 
                     SET HR_EXTRA_SOLICITADO = ?, 
                     HR_EXTRA_SOBRANTE = ?, 
                     ESTADO = ? ,
                     SELECCIONADO = ?
                     WHERE ID_HR_EXTRA = ?`,
                        [det.hrExtraSolicitado, det.hrExtraSobrante, nuevoEstado, nuevoEstado == 'utilizado' ? 1 : 0, det.idHrExtra]
                    );
                }

            }

            await connection.commit();
            res.status(201).json({ success: true, codigo: nuevoCodigo });

        } catch (error) {
            await connection.rollback();
            const code = error.message.includes("Ya existe") ? 200 : 500;
            res.status(code).json({ success: false, error: error.message });
        } finally {
            connection.release();
        }
    },
    getTypeBallot: async (req, res) => {
        try {
            // 1. Seleccionamos solo las columnas necesarias (evita exponer info innecesaria)
            // 2. Usamos la sintaxis de desestructuración correctamente
            const [rows] = await pool.query(`
        SELECT ID_TIPO_PAPELETA, DESCRIPCION 
        FROM TB_TIPO_PAPELETA
    `);

            // 3. Retornamos un objeto estructurado, es más escalable que retornar solo el array
            res.status(200).json({
                success: true,
                data: rows,
                count: rows.length
            });

        } catch (error) {
            // 4. Registro de errores en consola y respuesta al cliente
            console.error('Error al obtener tipos de papeleta:', error);
            res.status(500).json({
                success: false,
                message: 'Error interno del servidor al recuperar los tipos de papeleta'
            });
        }
    },
    postSolicitudHoursWorksEmployes: async (req, res) => {
        const {
            id_hora_extra,
            nroDocumento,
            nombreCompleto,
            horasAcumuladas,
            fecha,
            codigoTienda,
            comentario
        } = req.body;

        // Validaciones básicas
        if (!nroDocumento || !horasAcumuladas || !fecha) {
            return res.status(400).json({
                success: false,
                message: "Faltan datos obligatorios (Documento, Horas o Fecha)."
            });
        }

        const connection = await pool.getConnection();

        try {
            await connection.beginTransaction();

            // FOR UPDATE bloquea la fila hasta el commit/rollback: evita que dos solicitudes
            // simultáneas para la misma hora extra pasen ambas la validación de duplicados.
            const [existe] = await connection.execute(
                `SELECT ID_HORA_EXTRA FROM tb_autorizar_hr_extra 
             WHERE ID_HORA_EXTRA = ?
             FOR UPDATE`,
                [id_hora_extra]
            );

            if (existe.length > 0) {
                await connection.rollback();
                return res.status(409).json({
                    success: false,
                    message: "Ya existe una solicitud para esta hora extra."
                });
            }

            const [rows] = await connection.execute(
                `SELECT DESCRIPCION
                    FROM bd_metasperu.tb_lista_tienda t
                    WHERE t.SERIE_TIENDA = ?`,
                [codigoTienda]
            );

            const storeDescription = rows[0];

            const nivel = comentario == 'Tiene una papeleta ese dia.' ? 'RECURSOS HUMANOS' : 'GENERAL';

            const [result] = await connection.execute(
                `INSERT INTO tb_autorizar_hr_extra (
                ID_HORA_EXTRA,
                HR_EXTRA_ACOMULADO, 
                NRO_DOCUMENTO_EMPLEADO, 
                NOMBRE_COMPLETO, 
                APROBADO, 
                RECHAZADO, 
                FECHA, 
                CODIGO_TIENDA,  
                NIVEL
            ) VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?)`,
                [
                    id_hora_extra,
                    horasAcumuladas, // "01:30"
                    nroDocumento,
                    nombreCompleto,
                    fecha,           // "2026-04-24"
                    codigoTienda,
                    nivel || 'SISTEMAS'
                ]
            );

            await connection.execute(
                `UPDATE tb_hora_extra_empleado SET ESTADO = 'espera aprobacion' 
                    WHERE ID_HR_EXTRA = ?;`,
                [id_hora_extra]
            );

            await connection.commit();

            pushEmailQueue({
                email: ['itperu@metasperu.com', 'johnnygermano@metasperu.com', 'paulodosreis@metasperu.com', 'carlosmoron@metasperu.com'],
                subject: `Solicitud de autorización de horas extras - ${(storeDescription || {}).DESCRIPCION || 'OFICINA'}`,
                template: 'solicitudHorasExtras',
                variables: {
                    fecha: fecha,
                    nombre: nombreCompleto,
                    documento: nroDocumento,
                    horas: horasAcumuladas,
                    motivo: comentario
                }
            });

            res.status(201).json({
                success: true,
                message: "Solicitud de autorización enviada con exito.",
                id_hora_extra: id_hora_extra,
                estado: 'espera aprobacion',
                id: result.insertId
            });

        } catch (error) {
            await connection.rollback();
            console.error("Error al registrar autorización:", error);
            res.status(500).json({
                success: false,
                message: "Error interno del servidor al procesar la solicitud."
            });
        } finally {
            connection.release();
        }
    },
    postApprovalHoursWorksEmployes: async (req, res) => {
        const { id_auth_hrx, id_hrx, aprobado, comentario, usuario, nombre_empleado, hr_extra, tienda, fecha } = req.body;

        // Validación de entrada
        if (!id_hrx) {
            return res.status(200).json({ success: false, message: 'ID de autorización requerido.' });
        }

        const connection = await pool.getConnection();

        try {
            await connection.beginTransaction();

            // 1. Uso de parámetros (?) para prevenir inyección SQL
            // 2. Simplificación de la lógica de actualización

            const queryCheck = `
            SELECT ID_AUTH_HR_EXT, APROBADO, RECHAZADO 
            FROM tb_autorizar_hr_extra 
            WHERE ID_AUTH_HR_EXT = ?`;

            const [resultCheck] = await connection.execute(queryCheck, [id_auth_hrx]);

            if (resultCheck[0].RECHAZADO === 1) {
                await connection.rollback();
                return res.status(404).json({ success: false, message: 'Error en horas extras, consulte nuevamente las horas extras.' });
            }

            const query = `
            UPDATE tb_autorizar_hr_extra 
            SET APROBADO = ?, RECHAZADO = ?, COMENTARIO = ?, USUARIO_MODF = ? 
            WHERE ID_AUTH_HR_EXT = ?`;

            // Si es aprobado: aprobado=1, rechazado=0. Si no: aprobado=0, rechazado=1
            const values = [aprobado ? 1 : 0, aprobado ? 0 : 1, comentario, usuario, id_auth_hrx];

            const [result] = await connection.execute(query, values);

            if (aprobado) {
                pushEmailQueue({
                    email: ['itperu@metasperu.com', 'johnnygermano@metasperu.com', 'paulodosreis@metasperu.com', 'carlosmoron@metasperu.com'],
                    subject: `Respuesta de autorización de horas extras - ${tienda} ${nombre_empleado}`,
                    template: 'aprobacionHoraExtra',
                    variables: {
                        tienda: tienda,
                        fecha: fecha,
                        hrx: hr_extra,
                        usuario_responsable: usuario
                    }
                });
            } else {
                pushEmailQueue({
                    email: ['metasperurrhh@gmail.com', 'metasperurrhh2@gmail.com', 'itperu@metasperu.com', 'johnnygermano@metasperu.com', 'paulodosreis@metasperu.com', 'carlosmoron@metasperu.com'],
                    subject: `Respuesta de autorización de horas extras - ${tienda} ${nombre_empleado}`,
                    template: 'rechazoHoraExtra',
                    variables: {
                        tienda: tienda,
                        fecha: fecha,
                        hrx: hr_extra,
                        comentario: comentario,
                        usuario_responsable: usuario
                    }
                });
            }

            const query_hrx = `
            UPDATE tb_hora_extra_empleado 
            SET ESTADO = ?, APROBADO = ?, ISAPROBACION = ? 
            WHERE ID_HR_EXTRA = ?`;

            // Si es aprobado: aprobado=1, rechazado=0. Si no: aprobado=0, rechazado=1
            const values_hrx = [aprobado ? 'correcto' : 'rechazado', aprobado ? 1 : 0, aprobado ? 0 : 1, id_hrx];
            console.log(values_hrx);
            await connection.execute(query_hrx, values_hrx);

            if (result.affectedRows === 0) {
                await connection.rollback();
                return res.status(404).json({ success: false, message: 'Registro no encontrado.' });
            }

            await connection.commit();

            res.status(200).json({
                success: true,
                message: aprobado ? 'Autorización aprobada.' : 'Autorización rechazada.',
            });

        } catch (error) {
            await connection.rollback();
            console.error("Error en postApprovalHoursWorksEmployes:", error);
            res.status(500).json({
                success: false,
                message: 'Error interno del servidor al registrar la respuesta.'
            });
        } finally {
            // 3. SIEMPRE liberar la conexión al pool
            connection.release();
        }
    },
    getApprovalHoursWorksEmployes: async (req, res) => {
        const { codigoTienda, nivel } = req.body;

        const connection = await pool.getConnection();

        try {
            const query = `
            SELECT ID_AUTH_HR_EXT,HR_EXTRA_ACOMULADO,NRO_DOCUMENTO_EMPLEADO,NOMBRE_COMPLETO,APROBADO,RECHAZADO,FECHA,DESCRIPCION,ID_HORA_EXTRA,COMENTARIO,USUARIO_MODF 
            FROM tb_autorizar_hr_extra h
            INNER JOIN tb_lista_tienda t ON t.SERIE_TIENDA = h.CODIGO_TIENDA 
            WHERE h.CODIGO_TIENDA = ? AND h.NIVEL = ?
        `;

            const nivelConsulta = nivel == 'RRHH' ? 'RECURSOS HUMANOS' : 'GENERAL';

            const values = [codigoTienda, nivelConsulta];

            const [result] = await connection.execute(query, values);

            const parseData = result.map(item => {
                return {
                    id_auth_hr_ext: item.ID_AUTH_HR_EXT,
                    hr_extra: item.HR_EXTRA_ACOMULADO,
                    nro_documento: item.NRO_DOCUMENTO_EMPLEADO,
                    nombre_completo: item.NOMBRE_COMPLETO,
                    estado_auth: item.APROBADO == 1 ? 'aprobado' : item.RECHAZADO == 1 ? 'rechazado' : 'espera',
                    fecha: item.FECHA,
                    descripcion: item.DESCRIPCION,
                    id_hora_extra: item.ID_HORA_EXTRA,
                    comentario: item.COMENTARIO,
                    usuario_modf: item.USUARIO_MODF
                }
            });

            res.status(200).json({
                success: true,
                data: parseData,
            });

        } catch (error) {
            res.status(500).json({
                success: false,
                message: 'Error interno del servidor.'
            });
        } finally {
            if (connection) connection.release();
        }
    },
    getAllApprovalHoursWorksEmployes: async (req, res) => {
        let connection;
        try {
            // 1. Obtener conexión
            connection = await pool.getConnection();

            const query = `
              SELECT 
                ID_AUTH_HR_EXT, 
                HR_EXTRA_ACOMULADO, 
                NRO_DOCUMENTO_EMPLEADO, 
                NOMBRE_COMPLETO, 
                APROBADO, 
                RECHAZADO, 
                FECHA, 
                DESCRIPCION, 
                ID_HORA_EXTRA, 
                COMENTARIO, 
                USUARIO_MODF, 
                EMAIL,
                CODIGO_TIENDA 
            FROM bd_metasperu.tb_autorizar_hr_extra h
            INNER JOIN bd_metasperu.tb_lista_tienda t ON t.SERIE_TIENDA = h.CODIGO_TIENDA OR t.OLD_SERIE_TIENDA = h.CODIGO_TIENDA
            ORDER BY 
                /* Esta condición devuelve 0 si es verdad y 1 si es falso, 
                   por eso los que cumplen aparecen primero */
                (h.APROBADO = 0 AND h.RECHAZADO = 0) DESC, 
                h.FECHA DESC;
        `;

            // 2. Ejecutar consulta
            const [result] = await connection.execute(query);

            // 3. Mapeo de datos (más eficiente)
            const parseData = result.map(item => ({
                id_auth_hr_ext: item.ID_AUTH_HR_EXT,
                hr_extra: item.HR_EXTRA_ACOMULADO,
                nro_documento: item.NRO_DOCUMENTO_EMPLEADO,
                nombre_completo: item.NOMBRE_COMPLETO,
                estado_auth: item.APROBADO === 1 ? 'aprobado' : (item.RECHAZADO === 1 ? 'rechazado' : 'espera'),
                fecha: item.FECHA,
                descripcion: item.DESCRIPCION || 'OFICINA',
                id_hora_extra: item.ID_HORA_EXTRA,
                comentario: item.COMENTARIO,
                usuario_modf: item.USUARIO_MODF,
                store_code: item.CODIGO_TIENDA || '',
                email: item.EMAIL || ''
            }));

            res.status(200).json({ success: true, data: parseData });

        } catch (error) {
            console.error("Error en getAllApprovalHoursWorksEmployes:", error);
            res.status(500).json({ success: false, message: 'Error al consultar autorizaciones.' });
        } finally {
            // 4. PUNTO CRÍTICO: Liberar conexión siempre
            if (connection) connection.release();
        }
    },
    getAllBallotEmployesStore: async (req, res) => {
        const { old_codestore, codestore } = req.body;
        const currentYear = new Date().getFullYear();
        let connection;

        try {
            connection = await pool.getConnection();

            // Construcción segura de la consulta
            let query = `
            SELECT h.ID_HEAD_PAPELETA, h.CODIGO_PAPELETA, t.DESCRIPCION as TIENDA, 
                   h.FECHA_CREACION, h.FECHA_DESDE, h.HORA_SOLICITADA, 
                   p.DESCRIPCION, h.NOMBRE_COMPLETO
            FROM tb_head_papeleta h 
            INNER JOIN tb_lista_tienda t ON t.SERIE_TIENDA = h.CODIGO_TIENDA OR t.OLD_SERIE_TIENDA = h.CODIGO_TIENDA
            INNER JOIN tb_tipo_papeleta p ON h.ID_PAP_TIPO_PAPELETA = p.ID_TIPO_PAPELETA
            WHERE YEAR(h.FECHA_CREACION) = ?
        `;

            const params = [currentYear];

            if (codestore || old_codestore) {
                query += ` AND (h.CODIGO_TIENDA = ? OR h.CODIGO_TIENDA = ?)`;
                params.push(codestore);
                params.push(old_codestore);
            }

            query += ` ORDER BY h.ID_HEAD_PAPELETA DESC;`;

            // Ejecución usando parámetros para evitar SQL Injection
            const [result] = await connection.execute(query, params);

            const parseData = result.map(item => ({
                id_papaleta: item.ID_HEAD_PAPELETA,
                codigo_papeleta: item.CODIGO_PAPELETA,
                tienda: item.TIENDA,
                fecha_creacion: item.FECHA_CREACION,
                fecha_papeleta: item.FECHA_DESDE,
                hora_solicitada: item.HORA_SOLICITADA,
                concepto: item.DESCRIPCION,
                nombre_empleado: item.NOMBRE_COMPLETO
            }));

            res.status(200).json({ success: true, data: parseData });

        } catch (error) {
            console.error("Error en getAllBallotEmployesStore:", error);
            res.status(500).json({ success: false, message: 'Error interno del servidor.' });
        } finally {
            if (connection) connection.release();
        }
    },
    putUpdateDateScheduleStore: async (req, res) => {
        const { codeBallot, id_papeleta, nueva_fecha } = req.body;
        let connection;
        try {
            connection = await pool.getConnection();
            let query = `UPDATE tb_head_papeleta SET FECHA_DESDE = ?, FECHA_HASTA = ?, ISUPDATE = 1 WHERE ID_HEAD_PAPELETA = ?`;
            await connection.execute(query, [nueva_fecha, nueva_fecha, id_papeleta]);

            // 2. Consulta de Cabecera
            const headQuery = `SELECT 
                            h.CARGO_EMPLEADO,
                            h.CODIGO_PAPELETA,
                            h.CODIGO_TIENDA,
                            h.DESCRIPCION,
                            h.ESTADO_PAPELETA,
                            h.FECHA_CREACION,
                            h.FECHA_DESDE,
                            h.FECHA_HASTA,
                            h.HORA_ACUMULADA,
                            h.HORA_LLEGADA,
                            h.HORA_SALIDA,
                            h.HORA_SOLICITADA,
                            h.ID_HEAD_PAPELETA,
                            h.ID_PAP_TIPO_PAPELETA,
                            h.ISUPDATE,
                            h.ISBLOCKED,
                            h.NOMBRE_COMPLETO,
                            h.NRO_DOCUMENTO_EMPLEADO,
                            t.DESCRIPCION AS TIENDA,
                            p.DESCRIPCION AS TIPO_PAPELETA
                            FROM tb_head_papeleta h 
                            INNER JOIN tb_lista_tienda t ON t.SERIE_TIENDA = h.CODIGO_TIENDA
                            INNER JOIN tb_tipo_papeleta p ON h.ID_PAP_TIPO_PAPELETA = p.ID_TIPO_PAPELETA WHERE CODIGO_PAPELETA = ? LIMIT 1`;
            const [rowsHead] = await pool.query(headQuery, [codeBallot]);

            // 3. Verificación de existencia
            if (rowsHead.length === 0) {
                return res.status(404).json({ message: 'Papeleta no encontrada' });
            }

            const headData = rowsHead[0];
            const idHead = headData.ID_HEAD_PAPELETA;

            // 4. Consulta de Detalle
            const detailQuery = `SELECT * FROM tb_detalle_papeleta WHERE DET_ID_HEAD_PAPELETA = ?`;
            const [rowsDetail] = await pool.query(detailQuery, [idHead]);

            res.status(200).json({
                success: true,
                message: 'Fecha actualizada correctamente.',
                head_ballot: headData, // Enviamos el objeto directo, no el array de 1 posición
                detail_ballot: rowsDetail
            });
        } catch (error) {
            console.error("Error en putUpdateDateScheduleStore:", error);
            res.status(500).json({ success: false, message: 'Error interno del servidor.' });
        } finally {
            if (connection) connection.release();
        }
    },
    callResetPlugin: async (req, res) => {
        try {
            getIO().to('grupo_tiendas').emit('py_restart_service', []);
            res.json({ message: 'Plugin reiniciado' });
        } catch (error) {
            res.status(500).json({ message: 'Error al reiniciar el plugin', error });
        }
    }

};


// Función maestra para convertir Fecha + Hora en un objeto Date real
const crearFecha = (fechaStr, horaStr) => {
    if (!horaStr || horaStr.includes('--')) return null;
    return new Date(`${fechaStr}T${horaStr}`);
};

const analizarMetricasMadrugada = (dia, horaOficial) => {

    const CONFIG = {
        MIN_TOLERANCIA_ENTRADA: 6,
        MIN_BREAK_PERMITIDO: 60,
        MIN_TOLERANCIA_BREAK: 5,
        HORAS_LABORALES_META: 8
    };


    // 1. Configuración de entrada oficial para tardanza
    let dEntradaPrimera = crearFecha(dia.fecha, dia.entrada);
    let dOficial = crearFecha(dia.fecha, horaOficial);

    let totalMinutosTrabajados = 0;
    let totalMinutosBreak = 0;

    // 2. RECORRER TODOS LOS BLOQUES (Pueden ser 1, 2, 5 o más)
    const bloques = dia.marcaciones || [];

    bloques.forEach((bloque, index) => {
        let inicio = crearFecha(dia.fecha, bloque.hrIn);
        let fin = crearFecha(dia.fecha, bloque.hrOut);

        if (inicio && fin) {
            totalMinutosTrabajados += calcularDiferenciaMinutos(bloque.hrIn, bloque.hrOut);
        }

        // Calcular Break: Es el tiempo entre el fin del bloque actual 
        // y el inicio del siguiente bloque
        if (index < bloques.length - 1) {
            let finBloqueActual = crearFecha(dia.fecha, bloque.hrOut);
            let inicioSiguiente = crearFecha(dia.fecha, bloques[index + 1].hrIn);

            // Ajuste de madrugada para el break
            if (inicioSiguiente < finBloqueActual) {
                inicioSiguiente.setDate(inicioSiguiente.getDate() + 1);
            }

            if (finBloqueActual && inicioSiguiente) {
                const msBreak = inicioSiguiente - finBloqueActual;
                totalMinutosBreak += (msBreak / 1000 / 60);
            }
        }
    });

    // 3. Cálculo de Tardanza (Solo se evalúa la primera entrada del día)
    const minutosTardanza = dEntradaPrimera && dOficial
        ? (dEntradaPrimera - dOficial) / 1000 / 60
        : 0;

    const esTardanza = minutosTardanza > CONFIG.MIN_TOLERANCIA_ENTRADA;

    return {
        ...dia,
        tiempoBreak: fmt(totalMinutosBreak), // Suma de todos los intermedios
        horasEfectivas: minutosAHoras(totalMinutosTrabajados), // Suma de todos los bloques laborados
        tardanza: esTardanza ? 'tardanza' : 'correcto',
        minutosTardanza: minutosTardanza > 0 ? minutosTardanza : 0,
        excesoBreak: totalMinutosBreak > (CONFIG.MIN_BREAK_PERMITIDO + CONFIG.MIN_TOLERANCIA_BREAK) ? 'verificar' : 'correcto',
        jornadaIncompleta: (totalMinutosTrabajados / 60) < CONFIG.HORAS_LABORALES_META ? 'incompleta' : 'completa'
    };
};

const fmt = (minutosDecimales) => {
    if (!minutosDecimales || minutosDecimales <= 0) return "00:00";

    // Redondeamos al minuto más cercano para absorber los segundos
    // 418.966 se convertirá en 419
    const minutosRedondeados = Math.round(minutosDecimales);

    const hrs = Math.floor(minutosRedondeados / 60);
    const mins = minutosRedondeados % 60;

    // padStart asegura que siempre veamos 08:05 y no 8:5
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
};

const searchPapeletaEmpleado = async (fecha, documento) => {
    try {
        const query = `
            SELECT CODIGO_PAPELETA,HORA_SOLICITADA FROM TB_HEAD_PAPELETA 
            WHERE ID_PAP_TIPO_PAPELETA = 7 AND NRO_DOCUMENTO_EMPLEADO = ? AND FECHA_DESDE = ?
        `;

        const [rows] = await pool.query(query, [documento.trim(), fecha]);

        if (rows && rows.length > 0) {
            const rangoCompleto = rows[0].CODIGO_PAPELETA;
            const horaSolicitada = rows[0].HORA_SOLICITADA;

            //
            return {
                codigoPapeleta: rangoCompleto || "",
                horaSolicitada: horaSolicitada || "",
                isPapeleta: rangoCompleto.length > 0 ? true : false
            };
        }

        return { codigoPapeleta: "", isPapeleta: false }; // Valor por defecto

    } catch (error) {
        console.error("Error en searchPapeletaEmpleado:", error);
        return { codigoPapeleta: "", isPapeleta: false };
    }
}

const searchHorarioEmpleado = async (fecha, documento) => {
    try {
        console.log("Buscando horario para Documento:", documento, "en Fecha:", fecha);
        const query = `
            SELECT RH.RANGO_HORA 
            FROM TB_DIAS_TRABAJO DT
            INNER JOIN TB_RANGO_HORA RH ON RH.ID_RANGO_HORA = DT.ID_TRB_RANGO_HORA 
            INNER JOIN TB_DIAS_HORARIO DH ON DH.ID_DIAS = DT.ID_TRB_DIAS 
            WHERE DH.FECHA_NUMBER = ? AND DT.NUMERO_DOCUMENTO = ?
            LIMIT 1;
        `;

        const [rows] = await pool.query(query, [fecha, documento.trim()]);


        if (rows && rows.length > 0) {
            const rangoCompleto = rows[0].RANGO_HORA; // Ejemplo: "08:30 - 17:30"

            // Dividimos por la " - " y tomamos el primer elemento [0]
            // Usamos .trim() por si hay espacios extra alrededor
            const horaEntrada = rangoCompleto.split(' - ')[0].trim();

            return {
                rango: rangoCompleto,
                entradaOficial: horaEntrada // Esto devolverá "08:30"
            };
        }

        return { rango: "", entradaOficial: "08:00" }; // Valor por defecto

    } catch (error) {
        console.error("Error en searchHorarioEmpleado:", error);
        return { rango: "", entradaOficial: "08:00" };
    }
}

const searchDescansoEmpleado = async (fecha, documento) => {
    try {
        const query = `
            SELECT * 
            FROM TB_DIAS_LIBRE DL
            INNER JOIN TB_DIAS_HORARIO DH ON DH.ID_DIAS = DL.ID_TRB_DIAS
            WHERE DH.FECHA_NUMBER = ? AND DL.NUMERO_DOCUMENTO = ?
            LIMIT 1;
        `;

        const [rows] = await pool.query(query, [fecha, documento.trim()]);

        if (rows && rows.length > 0) {
            const diaDescanso = rows[0].DIA; // Ejemplo: "08:30 a 17:30"

            // Dividimos por la " a " y tomamos el primer elemento [0]
            // Usamos .trim() por si hay espacios extra alrededor

            return {
                descanso: diaDescanso
            };
        }

        return { descanso: "" }; // Valor por defecto

    } catch (error) {
        console.error("Error en searchHorarioEmpleado:", error);
        return { rango: "", entradaOficial: "08:00" };
    }
}

const formatearFechaParaDB = (fechaISO) => {
    // fechaISO viene como "2025-01-27"
    const [anio, mes, dia] = fechaISO.split('-');
    // Retornamos "27-1-2025" (quitando ceros a la izquierda del mes/día si es necesario)
    return `${dia}-${mes}-${anio}`;
};

// --- PROCESADOR PRINCIPAL ---
const procesarAsistenciaFinal = async (empleados, marcaciones) => {

    const resultadosPorEmpleado = await Promise.all(empleados.map(async (emp) => {
        const dni = emp.NUMDOC.trim();
        const susMarcaciones = marcaciones.filter(m => m.nroDocumento.trim() === dni);

        if (susMarcaciones.length === 0) return [];

        // 1. Agrupar por día
        const cajasExcluidas = ['9M1', '9M2', '9M3','HK1', 'HK2', 'HK3', 'HG1', 'HG2', 'HG3', 'HG4', 'HG5'];

        const grupos = susMarcaciones.reduce((acc, curr) => {
            // 1. Validamos si la caja actual NO está en la lista de excluidas

            if (!cajasExcluidas.includes(curr.caja)) {

                // 2. Si el día no existe en el acumulador, lo inicializamos
                if (!acc[curr.dia]) {
                    acc[curr.dia] = [];
                }

                // 3. Calculamos las horas del bloque
                curr.hrWorking = minutosAHoras(calcularDiferenciaMinutos(curr.hrIn, curr.hrOut));

                // 4. Agregamos el registro al grupo del día correspondiente
                acc[curr.dia].push(curr);
            }

            // IMPORTANTE: Siempre retornar el acumulador en cada iteración
            return acc;
        }, {});

        // 2. Procesar cada día dinámicamente
        const asistenciaDiaria = await Promise.all(Object.keys(grupos).map(async (fecha) => {
            // Ordenamos todas las marcaciones del día por hora de inicio
            const lista = grupos[fecha].sort((a, b) => a.hrIn.localeCompare(b.hrIn));
            const totalMarcaciones = lista.length;

            // LÓGICA DINÁMICA:
            const primera = lista[0]; // Siempre la primera del día
            const ultima = lista[totalMarcaciones - 1]; // Siempre la última del día

            //const fechaSQL = formatearFechaParaDB(fecha);
            // Consultas a DB en paralelo
            const [horarioDB, papeletaDB, diaDescanso] = await Promise.all([
                searchHorarioEmpleado(fecha, dni),
                searchPapeletaEmpleado(fecha, dni),
                searchDescansoEmpleado(fecha, dni)
            ]);

            // Construimos el registro base
            const registro = {
                documento: dni,
                nombre: primera.nombreCompleto,
                ejb: emp.CODEJB,
                tienda: emp.UNDSERVICIO,
                dia: fecha,
                fecha: fecha,

                // Métrica de visualización
                entrada: primera.hrIn,
                salidaFinal: ultima.hrOut || ultima.hrIn, // Si no tiene salida, usamos la entrada del último bloque

                // Estos campos ahora son informativos del primer y segundo bloque (si existen)
                salidaBreak: totalMarcaciones > 1 ? lista[0].hrOut : '--:--:--',
                retornoBreak: totalMarcaciones > 1 ? lista[1].hrIn : '--:--:--',

                // Datos de Horario/Papeleta
                entradaOficial: horarioDB.entradaOficial || "08:30",
                rango: (diaDescanso.descanso || "").length ? 'Descanso' : (horarioDB.rango || "Sin Horario"),
                codigoPapeleta: papeletaDB.codigoPapeleta || "",
                isPapeleta: papeletaDB.isPapeleta ? 'con papeleta' : 'sin papeleta',
                horaSolicitada: papeletaDB.horaSolicitada || "",
                // ENVIAMOS TODAS LAS MARCACIONES (las 5 o más)
                // Esto servirá para que en el Dashboard puedas hacer un "Ver más"
                marcaciones: lista,
                marcacionesLen: (lista || []).length,
                totalBloques: totalMarcaciones
            };

            // Aplicamos tu lógica de madrugada y cálculos de horas
            return analizarMetricasMadrugada(registro, registro.entradaOficial);
        }));

        return asistenciaDiaria;
    }));

    return resultadosPorEmpleado.flat();
};

/**
 * Calcula la diferencia en minutos entre dos horas (HH:mm)
 * Soporta cruce de medianoche (ej: 23:00 a 07:00)
 */
const calcularDiferenciaMinutos = (horaInicio, horaFin) => {
    if (!horaInicio || !horaFin) return 0;

    const [h1, m1] = horaInicio.split(':').map(Number);
    const [h2, m2] = horaFin.split(':').map(Number);

    const inicioEnMinutos = h1 * 60 + m1;
    const finEnMinutos = h2 * 60 + m2;

    let diferencia = finEnMinutos - inicioEnMinutos;

    // Si la diferencia es negativa, significa que pasó a otro día (Cruce de medianoche)
    if (diferencia < 0) {
        diferencia += 24 * 60;
    }

    return diferencia;
};

// Función para convertir minutos a formato legible "HH:mm"
const minutosAHoras = (totalMinutos) => {
    const hrs = Math.floor(totalMinutos / 60);
    const mins = totalMinutos % 60;
    return `${hrs.toString().padStart(2, '0')}:${mins.toString().padStart(2, '0')}`;
};

const generarNuevoCodigo = async (codigoTienda) => {
    // 1. Buscamos el último registro para esta tienda, ordenado por ID descendente
    // Filtramos por el código de tienda si es necesario o buscamos el máximo
    const [rows] = await pool.execute(
        `SELECT CODIGO_PAPELETAS 
         FROM tb_head_papeleta 
         WHERE CODIGO_TIENDA = ? 
         ORDER BY ID_HEAD_PAPELETA DESC 
         LIMIT 1`,
        [codigoTienda]
    );

    let nuevoCorrelativo = 1;

    if (rows.length > 0) {
        const ultimoCodigo = rows[0].CODIGO_PAPELETAS; // Ej: "P00100001"
        // Extraemos solo la parte numérica (asumiendo formato fijo)
        // Si el formato es P + 3 dígitos de tienda + 6 dígitos correlativo
        const parteNumerica = parseInt(ultimoCodigo.substring(4));
        nuevoCorrelativo = parteNumerica + 1;
    }

    // 2. Formateamos el número con ceros a la izquierda (ej: 000001)
    const correlativoFormateado = nuevoCorrelativo.toString().padStart(6, '0');

    // 3. Retornamos el código completo
    return `P${codigoTienda}${correlativoFormateado}`;
};

/**
 * Procesa y registra las horas extras considerando jornada normal (8h), 
 * lactancia (7h) y régimen Part-Time.
 */
const procesarYRegistrarHoras = async (listaRegistros) => {
    const inicio = Date.now();
    // 1. CONSTANTES DE TIEMPO (en minutos para precisión)
    const JORNADA_NORMAL_MINS = 8.0 * 60;    // 480 min
    const JORNADA_LACTANCIA_MINS = 7.0 * 60;  // 420 min
    const UMBRAL_PT_SEMANAL_MINS = 23.5 * 60; // 1380 min
    const MINIMO_PARA_REGISTRAR = 0.5;        // Horas mínimas para guardar en BD
    const MINIMO_PARA_REGISTRAR_PART_TIME = 0.25;

    // Fecha de control (evitar procesar el día actual en curso)
    const FECHA_HOY_DATE = new Date();

    const anio = FECHA_HOY_DATE.getFullYear();
    // .getMonth() va de 0 a 11, por eso sumamos 1. .padStart asegura los dos dígitos.
    const mes = String(FECHA_HOY_DATE.getMonth() + 1).padStart(2, '0');
    const dia = String(FECHA_HOY_DATE.getDate()).padStart(2, '0');

    const FECHA_HOY_STR = `${anio}-${mes}-${dia}`;

    const resumenFullTime = {};
    const resumenPartTimeDias = {};
    const stats = {
        recibidos: Array.isArray(listaRegistros) ? listaRegistros.length : 0,
        validos: 0,
        omitidos: 0,
        fullTime: 0,
        partTime: 0,
        insertados: 0,
        existentes: 0,
        errores: 0
    };

    if (!Array.isArray(listaRegistros) || listaRegistros.length === 0) {
        return { success: true, processed: 0, ...stats, tiempoMs: Date.now() - inicio };
    }

    // 2. CLASIFICACIÓN INICIAL Y CÁLCULO DE MINUTOS
    listaRegistros.forEach(reg => {
        // No procesar marcaciones del día de hoy
        console.log(1938, reg.dia, FECHA_HOY_STR);
        if (reg.dia === FECHA_HOY_STR) {
            stats.omitidos += 1;
            return;
        }

        const cajasExcluidas = ['9M1', '9M2', '9M3', 'HK1', 'HK2', 'HK3', 'HG1', 'HG2', 'HG3', 'HG4', 'HG5'];
        if (cajasExcluidas.includes(reg.caja)) {
            stats.omitidos += 1;
            return;
        }

        // Cálculo de minutos trabajados en el registro
        const horaEntrada = getHoraMarcacion(reg.hrIn);
        const horaSalida = getHoraMarcacion(reg.hrOut);

        if (!horaEntrada || !horaSalida || !reg.nroDocumento || !reg.dia) {
            console.warn('Registro omitido por datos incompletos:', {
                dia: reg.dia,
                nroDocumento: reg.nroDocumento,
                hrIn: reg.hrIn,
                hrOut: reg.hrOut
            });
            stats.omitidos += 1;
            return;
        }

        const minutos = calcularDiferenciaMinutos(horaEntrada, horaSalida);
        if (!Number.isFinite(minutos) || minutos <= 0) {
            stats.omitidos += 1;
            return;
        }

        stats.validos += 1;

        // Identificación de regímenes
        const esPartTime = reg.tpAsociado === '**';
        const esTurnoEspecial = horaSalida === '23:59:59' || horaEntrada === '00:00:00';

        // --- LÓGICA DE LACTANCIA ---
        let jornadaAplicada = JORNADA_NORMAL_MINS;
        let esLactanciaVigente = false;

        if (reg.tpAsociado && reg.tpAsociado.startsWith('*')) {
            const fechaInicioStr = reg.tpAsociado.substring(1); // Extrae YYYY-MM-DD
            const fechaInicioLactancia = new Date(fechaInicioStr);

            if (!isNaN(fechaInicioLactancia.getTime())) {
                // El beneficio dura exactamente 1 año
                const fechaFinLactancia = new Date(fechaInicioLactancia);
                fechaFinLactancia.setFullYear(fechaFinLactancia.getFullYear() + 1);

                // Validar si la fecha del registro está dentro del periodo de lactancia
                // Usamos la fecha del registro (reg.dia) para la comparación
                const fechaRegistro = new Date(reg.dia);
                if (fechaRegistro >= fechaInicioLactancia && fechaRegistro <= fechaFinLactancia) {
                    jornadaAplicada = JORNADA_LACTANCIA_MINS;
                    esLactanciaVigente = true;
                }
            }
        }

        // Agrupación por tipo de contrato
        if (esPartTime) {
            stats.partTime += 1;
            if (!resumenPartTimeDias[reg.dia]) {


                resumenPartTimeDias[reg.dia] = { totalMins: 0, nroDocumento: normalizarDocumento(reg.nroDocumento) };
            }
            resumenPartTimeDias[reg.dia].totalMins += minutos;
        } else {
            stats.fullTime += 1;
            if (!resumenFullTime[reg.dia]) {
                resumenFullTime[reg.dia] = {
                    totalMins: 0,
                    nroDocumento: normalizarDocumento(reg.nroDocumento),
                    count: 0,
                    especial: false,
                    limiteJornada: jornadaAplicada, // 420 o 480
                    lactancia: esLactanciaVigente
                };
            }
            resumenFullTime[reg.dia].totalMins += minutos;
            resumenFullTime[reg.dia].count += 1;
            if (esTurnoEspecial) resumenFullTime[reg.dia].especial = true;
        }
    });

    // 3. PROCESAR FULL-TIME (Cálculo Diario)
    const fechasFullTime = Object.keys(resumenFullTime);
    const documentosFullTime = [...new Set(fechasFullTime.map(fecha => resumenFullTime[fecha].nroDocumento).filter(Boolean))];
    const [diasLibresSet, papeletasMap] = await Promise.all([
        obtenerDiasLibresPorDocumentoYFecha(documentosFullTime, fechasFullTime),
        obtenerPapeletasPorDocumentoYFecha(documentosFullTime, fechasFullTime)
    ]);

    for (const [fecha, data] of Object.entries(resumenFullTime)) {
        let excesoMins = 0;
        let observacion = null;
        let esAprobacion = 0;

        // Consultas externas (Día libre y Papeletas)
        const key = `${data.nroDocumento}|${fechaKey(fecha)}`;

        const esDiaLibre = diasLibresSet.has(key);

        const papeletaRaw = papeletasMap.get(key) || { horas: '00:00' };
        const minsPapeleta = Math.round(tiempoADecimal(papeletaRaw.horas) * 60);

        const totalMinsEfectivos = data.totalMins + minsPapeleta;

        // Cálculo de exceso basado en la jornada que le corresponde (Normal o Lactancia)
        const excesoPreliminarMins = Math.max(0, totalMinsEfectivos - data.limiteJornada);
        const nivel = await validarNivelAutorizar(fecha, data.nroDocumento);
        console.log("Resultado de la consulta de nivel de autorización:", nivel);
        if (esDiaLibre) {
            excesoMins = totalMinsEfectivos;
            observacion = "Trabajo en su dia de descanso.";
            esAprobacion = 1; // Pasa a revisión directa
        } else {
            excesoMins = excesoPreliminarMins;
            const tag = data.lactancia ? "[LACTANCIA] " : "";

            // Lógica de validación de marcaciones
            if (data.count === 1) {
                observacion = tag + "Solo tiene 1 solo registro de marcacion";
                esAprobacion = 1;
            } else if (data.especial) {
                observacion = tag + "No marco salida";
                esAprobacion = 1;
                console.log(`Procesando ${fecha} para documento ${data.nroDocumento}: Total Minutos = ${data.totalMins}, Limite Jornada = ${data.limiteJornada}, Count = ${data.count}, Especial = ${data.especial}, Lactancia = ${data.lactancia}`);

            } else if (data.count > 2) {
                observacion = tag + "Marcacion irregular, verifique marcaciones.";
                esAprobacion = 1;
            } else if (nivel.nivel === 'RECURSOS HUMANOS') {
                observacion = tag + "Tiene una papeleta ese dia.";
                esAprobacion = 1;
            } else if (data.lactancia) {
                observacion = "Periodo de lactancia (Jornada reducida 7h).";
                esAprobacion = 0;
            }
        }

        // Conversión final a horas decimales para almacenamiento
        const excesoHorasFinal = Math.round((excesoMins / 60) * 100) / 100;

        if (excesoHorasFinal >= 3.00 && observacion === null) {
            observacion = "Verificar marcaciones, exceso de 3 horas.";
            esAprobacion = 1;
        }

        if (excesoHorasFinal >= MINIMO_PARA_REGISTRAR) {
            const result = await guardarEnBD(data.nroDocumento, fecha, excesoHorasFinal, observacion, esAprobacion);
            if (result.inserted) stats.insertados += 1;
            else if (result.reason === 'exists') stats.existentes += 1;
            else if (result.error) stats.errores += 1;
        }
    }

    // 4. PROCESAR PART-TIME (Cálculo Semanal)
    const resumenPorRangoSemana = {};
    for (const [dia, data] of Object.entries(resumenPartTimeDias)) {

        const rango = obtenerRangoSemana(dia);

        if (!resumenPorRangoSemana[rango]) {
            resumenPorRangoSemana[rango] = { totalMins: 0, nroDocumento: data.nroDocumento };
        }
        resumenPorRangoSemana[rango].totalMins += data.totalMins;
    }

    for (const [rangoSemana, data] of Object.entries(resumenPorRangoSemana)) {

        if (data.totalMins > UMBRAL_PT_SEMANAL_MINS) {
            const excesoMinsSemanal = data.totalMins - UMBRAL_PT_SEMANAL_MINS;
            const excesoHorasSemanal = Math.round((excesoMinsSemanal / 60) * 100) / 100;

            if (excesoHorasSemanal >= MINIMO_PARA_REGISTRAR_PART_TIME) {
                const result = await guardarEnBD(data.nroDocumento, rangoSemana, excesoHorasSemanal, "Exceso Part-Time Semanal", 0);
                if (result.inserted) stats.insertados += 1;
                else if (result.reason === 'exists') stats.existentes += 1;
                else if (result.error) stats.errores += 1;
            }
        }
    }

    return {
        success: true,
        processed: Object.keys(resumenFullTime).length,
        ...stats,
        tiempoMs: Date.now() - inicio
    };
};


/**
 * Consulta en la BD si el trabajador tiene ese día como libre
 */
const verificarDiaLibre = async (documento, fecha) => {
    try {
        // Tu query adaptado para usar parámetros seguros
        const fechaLimpia = normalizarFechaParaBD(fecha);


        const query = `
            SELECT TB_DIAS_HORARIO.ID_DIAS 
            FROM TB_DIAS_LIBRE 
            INNER JOIN TB_DIAS_HORARIO ON TB_DIAS_HORARIO.ID_DIAS = TB_DIAS_LIBRE.ID_TRB_DIAS
            WHERE TB_DIAS_LIBRE.NUMERO_DOCUMENTO = ?
            AND (FECHA_NUMBER = ? OR FECHA = ?);
        `;

        // Ejecución (asumiendo que usas mysql2 o similar con 'pool')
        const [rows] = await pool.execute(query, [documento, fechaLimpia, fecha]);

        // Si el query devuelve filas, significa que ES su día libre
        return rows.length > 0;
    } catch (error) {
        console.error("Error al verificar día libre:", error);
        return false; // Por seguridad, si falla, asumimos que no es libre
    }
};

const obtenerDiasLibresPorDocumentoYFecha = async (documentos, fechas) => {
    if (!documentos.length || !fechas.length) return new Set();

    const fechasLimpias = fechas.map(normalizarFechaReferencia).filter(Boolean);

    try {
        const [rows] = await pool.query(`
                        SELECT     
            DL.NUMERO_DOCUMENTO,     
            DH.FECHA_NUMBER,     
            DH.FECHA 
        FROM bd_metasperu.TB_DIAS_LIBRE DL 
        INNER JOIN bd_metasperu.TB_DIAS_HORARIO DH     
            ON DH.ID_DIAS = DL.ID_TRB_DIAS 

        WHERE DL.NUMERO_DOCUMENTO IN (?)

        AND (
            CASE

                -- DD-MM-YYYY
                WHEN DH.FECHA_NUMBER REGEXP '^[0-9]{1,2}-[0-9]{1,2}-[0-9]{4}$'
                THEN DATE_FORMAT(
                    STR_TO_DATE(DH.FECHA_NUMBER, '%d-%m-%Y'),
                    '%Y-%m-%d'
                )

                -- YYYY-MM-DD
                WHEN DH.FECHA_NUMBER REGEXP '^[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}$'
                THEN DATE_FORMAT(
                    STR_TO_DATE(DH.FECHA_NUMBER, '%Y-%m-%d'),
                    '%Y-%m-%d'
                )

            END
        )
        IN (?);
        `, [documentos, fechasLimpias]);

        const result = new Set();

        for (const row of rows) {

            const fechaNormalizada = fechaKey(row.FECHA_NUMBER);

            if (fechaNormalizada) {
                result.add(`${normalizarDocumento(row.NUMERO_DOCUMENTO)}|${fechaNormalizada}`);
            }
        }

        return result;
    } catch (error) {
        console.error("Error al precargar dias libres:", error);
        return new Set();
    }
};

const obtenerPapeletasPorDocumentoYFecha = async (documentos, fechas) => {
    if (!documentos.length || !fechas.length) return new Map();

    const fechasLimpias = fechas.map(normalizarFechaReferencia).filter(Boolean);

    try {
        const [rows] = await pool.query(`
            SELECT NRO_DOCUMENTO_EMPLEADO, FECHA_DESDE, HORA_SOLICITADA
            FROM tb_head_papeleta
            WHERE NRO_DOCUMENTO_EMPLEADO IN (?)
            AND FECHA_DESDE IN (?);
        `, [documentos, fechasLimpias]);

        const result = new Map();
        for (const row of rows) {
            const fechaNormalizada = fechaKey(row.FECHA_DESDE);
            if (fechaNormalizada) {
                result.set(`${normalizarDocumento(row.NRO_DOCUMENTO_EMPLEADO)}|${fechaNormalizada}`, {
                    horas: row.HORA_SOLICITADA || '00:00'
                });
            }
        }

        return result;
    } catch (error) {
        console.error("Error al precargar papeletas:", error);
        return new Map();
    }
};

const normalizarFechaParaBD = (fechaSistema) => {
    // fechaSistema suele ser "YYYY-MM-DD"
    const [anio, mes, dia] = fechaSistema.split('-');
    // parseInt elimina los ceros a la izquierda (04 -> 4)
    return `'${anio}-${mes}-${dia}'`;
};

const obtenerRangoSemana = (fechaStr) => {
    // 1. Aseguramos que la fecha sea solo "YYYY-MM-DD"
    const fechaLimpia = fechaStr.split(' ')[0];
    const [year, month, day] = fechaLimpia.split('-').map(Number);

    // 2. Creamos el objeto Date usando partes separadas para evitar el desfase de zona horaria
    // Nota: los meses en JS van de 0 a 11
    const d = new Date(year, month - 1, day);

    // 3. Obtenemos el día de la semana (0=Domingo, 1=Lunes, ..., 6=Sábado)
    const diaSemana = d.getDay();

    // Ajuste para que el Lunes sea el inicio (si es Domingo, retrocedemos 6 días)
    const diffToMonday = (diaSemana === 0 ? 6 : diaSemana - 1);

    // 4. Calculamos Lunes y Domingo
    const lunes = new Date(year, month - 1, day - diffToMonday);
    const domingo = new Date(lunes);
    domingo.setDate(lunes.getDate() + 6);

    // 5. Formateo manual (evitamos toISOString que causa errores con zonas horarias)
    const formatear = (date) => {
        const y = date.getFullYear();
        const m = String(date.getMonth() + 1).padStart(2, '0');
        const d = String(date.getDate()).padStart(2, '0');
        return `${y}-${m}-${d}`;
    };

    return `${formatear(lunes)} al ${formatear(domingo)}`;
}

const guardarEnBD = async (nroDocumento, fechaRef, excesoDecimal, observacion = null, isAprobacion = 0) => {
    console.log('guardarEnBD - parametros recibidos:', { nroDocumento, fechaRef, excesoDecimal, observacion, isAprobacion });
    const excesoTiempo = decimalATiempo(excesoDecimal);
    const estado = isAprobacion ? 'aprobar' : 'correcto';
    const fechaBase = fechaRef;

    if (!nroDocumento || !fechaBase || !excesoTiempo) {
        console.warn('guardarEnBD omitido por parametros incompletos:', {
            nroDocumento,
            fechaRef,
            fechaBase,
            excesoDecimal,
            excesoTiempo
        });
        return { inserted: false, reason: 'invalid_params' };
    }

    try {
        const [existe] = await pool.query(`
            SELECT ID_HR_EXTRA
            FROM tb_hora_extra_empleado
            WHERE NRO_DOCUMENTO_EMPLEADO = ?
            AND FECHA >= ?
            AND FECHA < DATE_ADD(?, INTERVAL 1 DAY)
            LIMIT 1;
        `, [nroDocumento, fechaBase, fechaBase]);

        if (existe.length > 0) {
            console.log('guardarEnBD - ya existe:', { nroDocumento, fechaBase });


            return { inserted: false, reason: 'exists' };
        }

        console.log('guardarEnBD - insertando:', { nroDocumento, fechaBase, excesoTiempo, estado });

        const [result] = await pool.query(`
            INSERT INTO tb_hora_extra_empleado 
            (NRO_DOCUMENTO_EMPLEADO, HR_EXTRA_ACUMULADO, HR_EXTRA_SOLICITADO, 
             HR_EXTRA_SOBRANTE, ESTADO, APROBADO, SELECCIONADO, FECHA, FECHA_MODIFICACION, OBSERVACION, ISAPROBACION)
            VALUES (?, ?, ?, ?, ?, ?, 0, ?, NOW(), ?, ?);
        `, [
            nroDocumento,
            excesoTiempo,       // HR_EXTRA_ACUMULADO
            '00:00',            // HR_EXTRA_SOLICITADO
            excesoTiempo,       // HR_EXTRA_SOBRANTE
            estado,             // ESTADO
            estado == 'correcto' ? 1 : 0, // APROBADO (nuevo valor)
            fechaRef,          // FECHA
            observacion,        // OBSERVACION
            isAprobacion        // ISAPROBACION (nuevo valor)
        ]);

        console.log('guardarEnBD insertado:', {
            id: result.insertId,
            nroDocumento,
            fecha: fechaRef,
            excesoTiempo,
            estado
        });

        return { inserted: result.affectedRows > 0, id: result.insertId };
    } catch (err) {
        // Defensa final contra condiciones de carrera: si dos llamadas concurrentes a
        // guardarEnBD pasan ambas el SELECT de "no existe" antes de que la primera inserte
        // (por ejemplo, el mismo webhook/proceso disparado dos veces), la segunda insercion
        // choca contra un UNIQUE KEY en (NRO_DOCUMENTO_EMPLEADO, FECHA) y cae aqui en vez de
        // crear un registro duplicado. Este UNIQUE KEY debe existir en la base de datos
        // (ver recomendaciones: no se puede crear una migracion sin acceso a la BD).
        if (err.code === 'ER_DUP_ENTRY') {
            console.warn('guardarEnBD - insercion concurrente detectada, ya existia:', { nroDocumento, fechaBase });
            return { inserted: false, reason: 'exists' };
        }

        console.error(`Error al insertar en guardarEnBD:`, {
            message: err.message,
            code: err.code,
            sqlMessage: err.sqlMessage,
            nroDocumento,
            fechaRef,
            fechaBase,
            excesoTiempo
        });
        return { inserted: false, error: err.message };
    }
}

/**
 * Convierte un número decimal (ej. 1.5) a formato de tiempo "01:30"
 */
const decimalATiempo = (decimal) => {
    const horas = Math.floor(decimal);
    const minutos = Math.round((decimal - horas) * 60);
    // Aseguramos que tengan 2 dígitos
    const hStr = String(horas).padStart(2, '0');
    const mStr = String(minutos).padStart(2, '0');
    return `${hStr}:${mStr}`;
}


/**
 * Convierte un tiempo "HH:MM" a número decimal para poder sumar
 */
const tiempoADecimal = (tiempo) => {

    if (!tiempo || typeof tiempo !== 'string') return 0;
    const [h, m] = tiempo.split(':').map(Number);
    return (h || 0) + ((m || 0) / 60);
}

// Función auxiliar para obtener semana del año
const getNumeroSemana = (fecha) => {
    const d = new Date(fecha);
    const firstDayOfYear = new Date(d.getFullYear(), 0, 1);
    const pastDaysOfYear = (d - firstDayOfYear) / 86400000;
    return Math.ceil((pastDaysOfYear + firstDayOfYear.getDay() + 1) / 7);
}

const procesarYResponder = async (listaRegistros, nroDocumento, fechaInicio, fechaFin) => {

    let registros = [];
    const documentoNormalizado = normalizarDocumento(nroDocumento);
    const registrosDelDocumento = (listaRegistros || []).filter((reg) => {
        return normalizarDocumento(reg.nroDocumento) === documentoNormalizado;
    });

    try {
        registros = await procesarYRegistrarHoras(registrosDelDocumento);
        console.log(2409, registros);
    } catch (error) {
        console.error("Error al procesar y registrar horas:", error);
        registros = { success: false, error: error.message };
    }
    // 2. Consultamos el saldo total en el rango solicitado por el frontend
    try {
        // 1. Obtener listado TOTAL (independientemente del estado)
        const [listaCompleta] = await pool.query(`
            SELECT *
            FROM tb_hora_extra_empleado 
            WHERE NRO_DOCUMENTO_EMPLEADO = ? 
            AND FECHA BETWEEN ? AND ?
            ORDER BY FECHA ASC
        `, [documentoNormalizado, fechaInicio, fechaFin]);

        // 2. Obtener solo los registros "Correctos" (ej. APROBADO o el estado que definas)
        // Ajusta 'APROBADO' por el valor real en tu BD
        const [listaCorrectos] = await pool.query(`
            SELECT HR_EXTRA_SOBRANTE,FECHA 
            FROM tb_hora_extra_empleado 
            WHERE NRO_DOCUMENTO_EMPLEADO = ? 
            AND FECHA BETWEEN ? AND ?
            AND ESTADO = 'correcto' 
        `, [documentoNormalizado, fechaInicio, fechaFin]);

        // 3. Sumar solo los correctos usando la utilidad que creamos
        const fechasProcesadas = new Set();
        const totalDecimal = listaCorrectos.reduce((acc, row) => {
            // Si la fecha ya fue procesada, ignoramos este registro y devolvemos el acumulado actual
            if (fechasProcesadas.has(row.FECHA)) {
                return acc;
            }

            // Si es una fecha nueva, la registramos en el Set
            fechasProcesadas.add(row.FECHA);

            // Sumamos el valor de este primer registro encontrado
            return acc + tiempoADecimal(row.HR_EXTRA_SOBRANTE);
        }, 0);

        console.log("Total calculado:", totalDecimal);

        // 3. Convertimos el total nuevamente a "HH:MM" para el Frontend
        const totalTiempo = decimalATiempo(totalDecimal);

        // 3. Retornamos el saldo para que el controlador lo envíe al Frontend
        const rHorasExtras = await validarHoraExtraPapeleta(listaCompleta);

        return {
            success: true,
            message: "Proceso completado correctamente",
            documento: documentoNormalizado,
            horasExtras: rHorasExtras,
            totalHorasFormato: totalTiempo, // Ejemplo: "12:30"
            totalHorasDecimal: totalDecimal, // Útil si necesitas validar lógicas internas
            registros: registros || [],
            marcaciones: registrosDelDocumento || []
        };
    } catch (error) {
        console.error("Error al obtener el saldo final:", error);
        throw error;
    }
}

const validarHoraExtraPapeleta = async (horasExtras = []) => {
    let connection;

    try {
        // 1. Identificar los candidatos a eliminar
        const idsAEliminar = new Set();

        const candidatos = horasExtras.filter(item =>
            item?.OBSERVACION === 'Tiene una papeleta ese dia.'
        );

        if (candidatos.length === 0) {
            return horasExtras; // Nada que hacer
        }

        connection = await pool.getConnection();
        await connection.beginTransaction();

        // 2. Verificar en BD y acumular los que se deben borrar
        for (const item of candidatos) {
            const { ID_HR_EXTRA, FECHA, NRO_DOCUMENTO_EMPLEADO } = item || {};

            if (!ID_HR_EXTRA) continue;

            const [rows] = await connection.query(
                `SELECT 1 
                 FROM tb_head_papeleta 
                 WHERE FECHA_DESDE = ? 
                   AND NRO_DOCUMENTO_EMPLEADO = ?
                 LIMIT 1`,
                [FECHA, NRO_DOCUMENTO_EMPLEADO]
            );

            // Si NO existe papeleta, marcar para eliminar
            if (rows.length === 0) {
                idsAEliminar.add(ID_HR_EXTRA);
            }
        }

        // 3. Ejecutar los DELETE solo de los identificados
        for (const id of idsAEliminar) {
            await connection.query(
                `DELETE FROM tb_hora_extra_empleado WHERE ID_HR_EXTRA = ?`,
                [id]
            );
        }

        await connection.commit();

        // 4. Retornar el array original MENOS los eliminados
        return horasExtras.filter(item => !idsAEliminar.has(item?.ID_HR_EXTRA));

    } catch (error) {
        if (connection) await connection.rollback();
        console.error('Error validando papeletas:', error);

        // Si falla algo en BD, no se eliminó nada → devolvemos todo igual
        return horasExtras;

    } finally {
        if (connection) connection.release();
    }
};

const validarNivelAutorizar = async (fecha, documento) => {
    try {
        // Combinamos ambas tablas en un solo JOIN
        const query = `
            SELECT * 
            FROM tb_head_papeleta h
            WHERE h.FECHA_DESDE = ? 
            AND h.NRO_DOCUMENTO_EMPLEADO = ?
            LIMIT 1;
        `;

        const [rows] = await pool.query(query, [fecha, documento]);
        console.log("Resultado de la consulta de nivel de autorización:", rows);
        // Si encontramos al menos un registro, el nivel es RRHH
        return {
            nivel: rows.length > 0 ? "RECURSOS HUMANOS" : "GENERAL",
            horas: ((rows || [])[0] || {}).HORA_SOLICITADA || '00:00'
        };

    } catch (error) {
        console.error("Error al validar nivel de autorización:", error);
        // Es mejor devolver null o un estado de error manejable
        return { nivel: "ERROR" };
    }
};

const hrPapeleta = async (fecha, documento) => {
    try {
        // Combinamos ambas tablas en un solo JOIN
        const query = `
            SELECT * 
            FROM tb_head_papeleta h
            WHERE h.FECHA_DESDE = ? AND NRO_DOCUMENTO_EMPLEADO = ?
            LIMIT 1;
        `;

        const [rows] = await pool.query(query, [fecha, documento]);

        // Si encontramos al menos un registro, el nivel es RRHH
        return {
            horas: ((rows || [])[0] || {}).HORA_SOLICITADA || '00:00'
        };

    } catch (error) {
        console.error("Error al validar nivel de autorización:", error);
        // Es mejor devolver null o un estado de error manejable
        return { nivel: "ERROR" };
    }
};

const processDiaBLock = (fecha) => {
    const fechaVariable = fecha;

    let dia = "";
    let mes = "";
    let anio = "";

    const partes = fechaVariable.split('-');

    // Detectar formato automáticamente
    if (partes[0].length === 4) {
        // YYYY-MM-DD
        [anio, mes, dia] = partes;
    } else {
        // DD-MM-YYYY
        [dia, mes, anio] = partes;
    }

    // Crear fecha
    const fechaAComparar = new Date(
        parseInt(anio),
        parseInt(mes) - 1,
        parseInt(dia)
    );

    const hoy = new Date();
    hoy.setHours(0, 0, 0, 0);

    // 3. Comparas directamente usando operadores relacionales
    const esIgualOMenor = fechaAComparar <= hoy;

    return esIgualOMenor;
};

const formatearFechaDinamica = (textoEntrada) => {
    const meses = {
        'ene': '01', 'feb': '02', 'mar': '03', 'abr': '04', 'may': '05', 'jun': '06',
        'jul': '07', 'ago': '08', 'sep': '09', 'oct': '10', 'nov': '11', 'dic': '12'
    };

    // 1. Separar y limpiar espacios/minúsculas
    const partes = textoEntrada.split('-').map(p => p.trim().toLowerCase());

    const dia = partes[0].padStart(2, '0');
    const mesTexto = partes[1];

    // 2. OBTENER EL AÑO ACTUAL DE FORMA DINÁMICA 
    const anioActual = new Date().getFullYear(); // Esto devolverá 2026, 2027, etc.

    // 3. Obtener el número del mes
    const mesNumero = meses[mesTexto];

    // 4. Armar el resultado final
    return `${dia}-${mesNumero}-${anioActual}`;
}

const normalizarFecha = (fecha) => {
    const partes = fecha.split('-');

    // Si la primera parte tiene 4 dígitos => YYYY-MM-DD
    if (partes[0].length === 4) {
        const [anio, mes, dia] = partes;
        return `${dia.padStart(2, '0')}-${mes.padStart(2, '0')}-${anio}`;
    }

    // DD-MM-YYYY
    const [dia, mes, anio] = partes;
    return `${dia.padStart(2, '0')}-${mes.padStart(2, '0')}-${anio}`;
}


async function procesarRespuesta(response) {

    const resParse = await Promise.all(response.map(async (row) => {

        // Mapeamos de forma asíncrona cada día de asistencia
        const asistenciaConHorario = await Promise.all(
            row.asistencia.map(async (dia) => {
                // AQUÍ SÍ necesitas el await porque la función es async
                const horarioEncontrado = await searchHorarioEmpleado(dia.fecha, row.documento);

                return {
                    ...dia,
                    horario: horarioEncontrado
                };
            })
        );

        return {
            ...row,
            asistencia: asistenciaConHorario
        };
    }));

    return resParse;
}
