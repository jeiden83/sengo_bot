const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const COLORS = {
    reset: "\x1b[0m",
    gray: "\x1b[90m",
    cyan: "\x1b[36m",      // Trigger
    yellow: "\x1b[33m",    // Process
    green: "\x1b[32m",     // Success
    red: "\x1b[31m",       // Failed
    magenta: "\x1b[35m"    // System
};

class Logger {
    constructor(message, commandName, args) {
        this.id = crypto.randomBytes(3).toString('hex');
        this.startTime = Date.now();
        this.user = message ? message.author.tag : "SYSTEM";
        this.guild = message ? (message.guild ? message.guild.name : "DM") : "SYSTEM";
        this.command = commandName || "SYSTEM";
        this.args = args ? (args.filter(Boolean).join(" ") || "(Ninguno)") : "";
    }

    // Comandos en ejecución (para diagnóstico de CPU en resourceMonitor)
    static active = new Map();

    static getTimestamp() {
        const d = new Date();
        return d.toTimeString().split(' ')[0]; // HH:MM:SS
    }

    static getLocalDateString() {
        const d = new Date();
        const year = d.getFullYear();
        const month = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
    }

    // Escribe el log de forma persistente en local (sin caracteres ANSI de color) usando un WriteStream diario
    static writeToLogFile(rawText) {
        try {
            const today = Logger.getLocalDateString();
            if (Logger.currentLogDate !== today || !Logger.logStream) {
                if (Logger.logStream) {
                    try { Logger.logStream.end(); } catch (_) {}
                }
                const logsDir = path.join(process.cwd(), 'db/local/logs');
                if (!fs.existsSync(logsDir)) {
                    fs.mkdirSync(logsDir, { recursive: true });
                }
                const logFile = path.join(logsDir, `${today}.log`);
                Logger.logStream = fs.createWriteStream(logFile, { flags: 'a', encoding: 'utf8' });
                Logger.logStream.on('error', (err) => {
                    console.error("Error en stream de log:", err.message);
                });
                Logger.currentLogDate = today;
            }
            const timestamp = Logger.getTimestamp();
            // Sanitizar saltos de línea y caracteres de control para prevenir log injection (SEC-17)
            const safeText = String(rawText ?? '')
                .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
                .replace(/[\r\n]+/g, ' ')
                .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
            Logger.logStream.write(`[${timestamp}] ${safeText}\n`);
        } catch (error) {
            console.error("Error escribiendo en el archivo de log:", error);
        }
    }

    // EVENTOS DE SISTEMA: Inicio, Conexión DB y Apagado
    static system(message) {
        const header = `${COLORS.magenta}[SYSTEM]${COLORS.reset}`;
        const time = `${COLORS.gray}[${Logger.getTimestamp()}]${COLORS.reset}`;
        
        console.log(`${header} ${time} -> ${message}`);
        Logger.writeToLogFile(`[SYSTEM] -> ${message}`);
    }

    // PASO 1: Inicio / Trigger del comando
    trigger(planDescription = "Iniciando ejecución") {
        Logger.active.set(this.id, this);
        const header = `${COLORS.cyan}[TRIGGER]${COLORS.reset}`;
        const time = `${COLORS.gray}[${Logger.getTimestamp()}]${COLORS.reset}`;
        const meta = `[${this.user}] [${this.guild}] [s.${this.command}]`;
        const step = `${COLORS.cyan}[PASO 1/3: INICIO]${COLORS.reset}`;
        
        console.log(`${header} ${time} ${meta} ${step} -> ${planDescription} | Params: "${this.args}" ${COLORS.gray}[ID: ${this.id}]${COLORS.reset}`);
        
        Logger.writeToLogFile(`[TRIGGER] [${this.user}] [${this.guild}] [s.${this.command}] [PASO 1/3: INICIO] -> ${planDescription} | Params: "${this.args}" [ID: ${this.id}]`);
    }

    // PASO 2: En proceso (Peticiones externas / DB)
    process(actionDescription) {
        const header = `${COLORS.yellow}[PROCESS]${COLORS.reset}`;
        const time = `${COLORS.gray}[${Logger.getTimestamp()}]${COLORS.reset}`;
        const meta = `[${this.user}] [${this.guild}] [s.${this.command}]`;
        const step = `${COLORS.yellow}[PASO 2/3: PROCESANDO]${COLORS.reset}`;
        
        console.log(`${header} ${time} ${meta} ${step} -> ${actionDescription}... ${COLORS.gray}[ID: ${this.id}]${COLORS.reset}`);
        
        Logger.writeToLogFile(`[PROCESS] [${this.user}] [${this.guild}] [s.${this.command}] [PASO 2/3: PROCESANDO] -> ${actionDescription}... [ID: ${this.id}]`);
    }

    // PASO 3 (ÉXITO): Completado de forma exitosa
    success(details) {
        Logger.active.delete(this.id);
        const duration = Date.now() - this.startTime;
        const header = `${COLORS.green}[SUCCESS]${COLORS.reset}`;
        const time = `${COLORS.gray}[${Logger.getTimestamp()}]${COLORS.reset}`;
        const meta = `[${this.user}] [${this.guild}] [s.${this.command}]`;
        const step = `${COLORS.green}[PASO 3/3: COMPLETADO]${COLORS.reset}`;
        
        console.log(`${header} ${time} ${meta} ${step} -> ${COLORS.green}${details}${COLORS.reset} ${COLORS.gray}(Latencia: ${duration}ms) [ID: ${this.id}]${COLORS.reset}`);
        
        Logger.writeToLogFile(`[SUCCESS] [${this.user}] [${this.guild}] [s.${this.command}] [PASO 3/3: COMPLETADO] -> ${details} (Latencia: ${duration}ms) [ID: ${this.id}]`);
    }

    // PASO 3 (FALLO): Ejecución fallida o controlada
    failed(reason) {
        Logger.active.delete(this.id);
        const duration = Date.now() - this.startTime;
        const header = `${COLORS.red}[FAILED ]${COLORS.reset}`;
        const time = `${COLORS.gray}[${Logger.getTimestamp()}]${COLORS.reset}`;
        const meta = `[${this.user}] [${this.guild}] [s.${this.command}]`;
        const step = `${COLORS.red}[PASO 3/3: FALLIDO]${COLORS.reset}`;
        
        console.log(`${header} ${time} ${meta} ${step} -> ${COLORS.red}Error: ${reason}${COLORS.reset} ${COLORS.gray}(Latencia: ${duration}ms) [ID: ${this.id}]${COLORS.reset}`);
        
        Logger.writeToLogFile(`[FAILED ] [${this.user}] [${this.guild}] [s.${this.command}] [PASO 3/3: FALLIDO] -> Error: ${reason} (Latencia: ${duration}ms) [ID: ${this.id}]`);
    }
}

module.exports = Logger;
