/**
 * models/SkillsModel.js
 * Motor analítico de descomposición de habilidades y cinemática de mapas de osu!.
 * Soporta los 4 modos: osu! (Standard), Taiko, Catch (Fruits) y Mania.
 */

/**
 * Función de mapeo asintótico calibrada para normalizar la maestría a escala 0-100.
 * Satura hacia 99-100 en desempeños sobrehumanos y escala de forma fluida en rangos intermedios.
 */
function mapToSkillCurve(val) {
    if (!val || val <= 0) return 0;
    const factor = Math.pow(8.0 / (val / 72.0 + 8.0), 10);
    return Math.min(100, Math.max(0, -101.0 * factor + 101.0));
}

/**
 * Calcula el Acc PP estimado a partir del OD, precisión y cantidad de objetos.
 * Basado en la formulación de rendimiento de osu! estándar.
 */
function estimateAccPP(od, accPct, totalHits, isHR, isEZ, isDT, isHT) {
    const acc = Math.max(0, Math.min(100, accPct)) / 100;
    if (acc < 0.8) return 0;
    // ponytail: Cálculo nativo del OD efectivo según ventana de impacto 300 (HitWindow300)
    let hitWindow300 = 80 - 6 * od;
    if (isEZ) hitWindow300 = 80 - 6 * (od * 0.5);
    if (isHR) hitWindow300 = 80 - 6 * Math.min(10, od * 1.4);

    if (isDT) hitWindow300 /= 1.5;
    if (isHT) hitWindow300 /= 0.75;

    const effOD = Math.max(0, Math.min(11.1, (80 - hitWindow300) / 6));
    const nObjects = Math.max(1, totalHits || 1000);
    const lengthBonus = Math.min(1.15, Math.pow(nObjects / 1500, 0.3));
    return Math.pow(1.52163, effOD) * Math.pow((acc - 0.8) / 0.2, 2.4) * lengthBonus * 2.2;
}

// ponytail: Fórmulas analíticas de descomposición de habilidades para Taiko, Catch y Mania
function calculateTaikoSkillsForScore(s) {
    const pp = Number(s.pp || 0);
    const accuracy = Number(s.accuracy != null ? s.accuracy : 0.98);
    const accPct = accuracy <= 1 ? accuracy * 100 : accuracy;

    const modsList = Array.isArray(s.mods)
        ? s.mods.map(m => (typeof m === "string" ? m : m.acronym || "")).filter(Boolean)
        : (typeof s.mods === "string" ? s.mods.match(/.{1,2}/g) || [] : []);
    const upperMods = modsList.map(m => m.toUpperCase());
    const modsSet = new Set(upperMods);

    const isDT = modsSet.has("DT") || modsSet.has("NC");
    const isHT = modsSet.has("HT") || modsSet.has("DC");
    const isHR = modsSet.has("HR");
    const isEZ = modsSet.has("EZ");
    const isHD = modsSet.has("HD");
    const isFL = modsSet.has("FL");

    const bpm = Number(s.beatmap?.bpm || 180);
    const od = Number(s.beatmap?.accuracy || 7.0);
    const circles = Number(s.beatmap?.count_circles || 0);
    const hitLength = Math.max(20, Number(s.beatmap?.hit_length || 100));

    const effBPM = bpm * (isDT ? 1.5 : (isHT ? 0.75 : 1.0));
    const effLen = hitLength / (isDT ? 1.5 : (isHT ? 0.75 : 1.0));
    const density = circles / Math.max(1, effLen);

    let effOD = od;
    if (isHR) effOD = Math.min(10, od * 1.4);
    if (isEZ) effOD = od * 0.5;
    if (isDT) effOD = Math.min(11.1, effOD * 1.11);
    const lengthBonus = Math.min(1.2, Math.pow(circles / 1200, 0.25));
    const rawAccPP = Math.pow(1.42, effOD) * Math.pow(Math.max(0, (accPct - 80) / 20), 2.6) * lengthBonus * 2.6;

    const strainPP = Math.max(1, Math.pow(Math.max(0, Math.pow(pp, 1.1) - Math.pow(Math.min(rawAccPP, pp * 0.4), 1.1)), 1 / 1.1));

    const bpmSpeedFactor = Math.max(0, Math.min(1.0, (effBPM - 160) / 100));
    const densityFactor = Math.max(0, Math.min(1.0, (density - 3.5) / 4.0));
    const circleBonus = circles >= 1000 ? Math.min(0.3, (circles - 800) / 2000) : 0;
    const staminaShare = Math.max(0.2, Math.min(0.85, (bpmSpeedFactor * 0.55) + (densityFactor * 0.45) + circleBonus));
    const rawStaminaPP = strainPP * staminaShare;

    const colorShare = Math.max(0.15, Math.min(0.75, 1.0 - staminaShare * 0.7 + (isHD ? 0.08 : 0)));
    const rawColorPP = strainPP * colorShare;

    const stars = Number(s.beatmap?.difficulty_rating || 5.0);
    const rhythmFactor = Math.max(0.2, Math.min(0.9, (stars / 9.0) * 0.7 + (effOD / 10) * 0.3));
    const rawRhythmPP = (rawStaminaPP * 0.4 + rawColorPP * 0.4) * rhythmFactor * (isFL ? 1.25 : 1.0);

    const playStamina = mapToSkillCurve(rawStaminaPP / 3.0);
    const playColor = mapToSkillCurve(rawColorPP / 2.6);
    const playRhythm = mapToSkillCurve(rawRhythmPP / 2.4);
    const playAcc = mapToSkillCurve(rawAccPP / 1.2);

    return {
        skills: { stamina: playStamina, color: playColor, rhythm: playRhythm, acc: playAcc },
        scaledRaw: {
            stamina: rawStaminaPP / 3.0,
            color: rawColorPP / 2.6,
            rhythm: rawRhythmPP / 2.4,
            acc: rawAccPP / 1.2
        }
    };
}

function calculateCatchSkillsForScore(s) {
    const pp = Number(s.pp || 0);
    const accuracy = Number(s.accuracy != null ? s.accuracy : 1.0);
    const accPct = accuracy <= 1 ? accuracy * 100 : accuracy;

    const modsList = Array.isArray(s.mods)
        ? s.mods.map(m => (typeof m === "string" ? m : m.acronym || "")).filter(Boolean)
        : (typeof s.mods === "string" ? s.mods.match(/.{1,2}/g) || [] : []);
    const upperMods = modsList.map(m => m.toUpperCase());
    const modsSet = new Set(upperMods);

    const isDT = modsSet.has("DT") || modsSet.has("NC");
    const isHT = modsSet.has("HT") || modsSet.has("DC");
    const isHR = modsSet.has("HR");
    const isEZ = modsSet.has("EZ");
    const isHD = modsSet.has("HD");
    const isFL = modsSet.has("FL");

    const cs = Number(s.beatmap?.cs || 4.0);
    const ar = Number(s.beatmap?.ar || 9.0);
    const bpm = Number(s.beatmap?.bpm || 180);
    const circles = Number(s.beatmap?.count_circles || 0);
    const sliders = Number(s.beatmap?.count_sliders || 0);
    const hitLength = Math.max(20, Number(s.beatmap?.hit_length || 100));

    const effBPM = bpm * (isDT ? 1.5 : (isHT ? 0.75 : 1.0));
    const effLen = hitLength / (isDT ? 1.5 : (isHT ? 0.75 : 1.0));
    const effCS = isHR ? Math.min(10, cs * 1.3) : (isEZ ? cs * 0.5 : cs);
    const plateScale = Math.max(0.6, effCS / 4.0);

    let effAR = ar;
    if (isHR) effAR = Math.min(10, ar * 1.4);
    if (isEZ) effAR = ar * 0.5;
    if (isDT) effAR = ar <= 5 ? (5 + (ar * 0.75)) : (5 + (ar - 5) * 0.75 * (2 / 3) + 2.5);

    const dropletLoss = Math.max(0, 100 - accPct);
    const precisionFactor = Math.pow(Math.max(0, 1 - (dropletLoss * 1.5)), 3);
    const rawPrecisionPP = (pp * 0.28) * precisionFactor * Math.min(1.2, Math.pow((circles + sliders) / 1000, 0.2));

    const movementShare = 0.55 * plateScale;
    const rawMovementPP = pp * movementShare;

    const hyperSpeedFactor = Math.max(0, Math.min(1.2, (effBPM - 170) / 90)) * (isDT ? 1.25 : 1.0);
    const rawSpeedPP = pp * (0.35 + hyperSpeedFactor * 0.25);

    let readingMult = 1.0;
    if (isHD) readingMult *= 1.22;
    if (isFL) readingMult *= 1.60;
    if (isEZ) readingMult *= 1.45;
    if (effAR > 10.0) readingMult *= (1 + (effAR - 10.0) * 0.12);
    else if (effAR < 8.5) readingMult *= (1 + (8.5 - effAR) * 0.09);
    const rawReadingPP = (rawMovementPP * 0.45 + rawSpeedPP * 0.45) * readingMult;

    const playMovement = mapToSkillCurve(rawMovementPP / 4.2);
    const playSpeed = mapToSkillCurve(rawSpeedPP / 3.2);
    const playPrecision = mapToSkillCurve(rawPrecisionPP / 1.1);
    const playReading = mapToSkillCurve(rawReadingPP / 3.4);

    return {
        skills: { movement: playMovement, speed: playSpeed, acc: playPrecision, reading: playReading },
        scaledRaw: {
            movement: rawMovementPP / 4.2,
            speed: rawSpeedPP / 3.2,
            acc: rawPrecisionPP / 1.1,
            reading: rawReadingPP / 3.4
        }
    };
}

function calculateManiaSkillsForScore(s) {
    const pp = Number(s.pp || 0);
    const accuracy = Number(s.accuracy != null ? s.accuracy : 0.98);
    const accPct = accuracy <= 1 ? accuracy * 100 : accuracy;

    const modsList = Array.isArray(s.mods)
        ? s.mods.map(m => (typeof m === "string" ? m : m.acronym || "")).filter(Boolean)
        : (typeof s.mods === "string" ? s.mods.match(/.{1,2}/g) || [] : []);
    const upperMods = modsList.map(m => m.toUpperCase());
    const modsSet = new Set(upperMods);

    const isDT = modsSet.has("DT") || modsSet.has("NC");
    const isHT = modsSet.has("HT") || modsSet.has("DC");
    const isHD = modsSet.has("HD");
    const isFL = modsSet.has("FL");

    const cs = Number(s.beatmap?.cs || 4);
    const od = Number(s.beatmap?.accuracy || 8.0);
    const bpm = Number(s.beatmap?.bpm || 160);
    const circles = Number(s.beatmap?.count_circles || 0);
    const sliders = Number(s.beatmap?.count_sliders || 0);
    const totalObj = Math.max(1, circles + sliders);
    const hitLength = Math.max(20, Number(s.beatmap?.hit_length || 100));

    const effBPM = bpm * (isDT ? 1.5 : (isHT ? 0.75 : 1.0));
    const effLen = hitLength / (isDT ? 1.5 : (isHT ? 0.75 : 1.0));
    const nps = totalObj / effLen;

    const lnRatio = sliders / totalObj;

    const accFactor = Math.pow(Math.max(0, (accPct - 85) / 15), 3);
    const rawAccPP = (pp * 0.25) * accFactor * Math.pow(1.15, od);

    const speedRatio = Math.max(0.1, 1.0 - lnRatio * 0.8);
    const npsFactor = Math.max(0.2, Math.min(1.3, (nps - 6) / 10));
    const rawStreamPP = pp * (0.45 * speedRatio + npsFactor * 0.2);

    const chordDensity = Math.max(0.2, Math.min(1.2, (totalObj / (effBPM * (effLen / 60))) / 1.5));
    const rawJackPP = pp * (0.40 * chordDensity + (cs >= 7 ? 0.15 : 0));

    const lnFactor = Math.min(1.5, lnRatio * 2.8 + 0.15);
    const rawTechPP = pp * (0.35 * lnFactor + (isHD ? 0.1 : 0) + (isFL ? 0.15 : 0));

    const playStream = mapToSkillCurve(rawStreamPP / 4.0);
    const playJack = mapToSkillCurve(rawJackPP / 3.8);
    const playAcc = mapToSkillCurve(rawAccPP / 1.5);
    const playTech = mapToSkillCurve(rawTechPP / 3.2);

    return {
        skills: { stream: playStream, jack: playJack, acc: playAcc, tech: playTech },
        scaledRaw: {
            stream: rawStreamPP / 4.0,
            jack: rawJackPP / 3.8,
            acc: rawAccPP / 1.5,
            tech: rawTechPP / 3.2
        },
        keymode: `${cs}K`
    };
}

/**
 * Analiza skills del jugador a partir de sus mejores puntuaciones mediante
 * descomposición cinético-analítica de PP y curva de saturación de maestría.
 * Soporta modos: osu (Standard), taiko, fruits (Catch) y mania.
 */
function analyzeSkills(scores, returnBreakdown = false, mode = "osu") {
    let normMode = (mode || "osu").toLowerCase();
    if (normMode === "std") normMode = "osu";
    if (normMode === "catch" || normMode === "ctb") normMode = "fruits";

    const MODE_SKILLS = {
        osu: ["aim", "speed", "acc", "reading"],
        taiko: ["stamina", "color", "rhythm", "acc"],
        fruits: ["movement", "speed", "acc", "reading"],
        mania: ["stream", "jack", "acc", "tech"]
    };
    const skillKeys = MODE_SKILLS[normMode] || MODE_SKILLS.osu;

    if (!scores || scores.length === 0) {
        const defaultStats = {
            modStats: { NM: 100 },
            topPlayPP: 0,
            mode: normMode,
            skillKeys
        };
        skillKeys.forEach(k => {
            defaultStats[k] = k === "acc" ? 50.00 : 35.00;
            if (returnBreakdown) {
                const capKey = k.charAt(0).toUpperCase() + k.slice(1);
                defaultStats[`top${capKey}`] = [];
            }
        });
        return defaultStats;
    }

    let dtWeight = 0, hrWeight = 0, hdWeight = 0, flWeight = 0, nmWeight = 0, ezWeight = 0, htWeight = 0;
    const rawSums = {};
    skillKeys.forEach(k => { rawSums[k] = 0; });
    let totalWeight = 0;
    const scoredPlays = [];
    const keyCounts = {};

    const AIM_NERF = 3.7;
    const SPEED_NERF = 2.5;
    const ACC_NERF = 1.1;
    const READING_NERF = 2.4;

    for (let i = 0; i < scores.length; i++) {
        const s = scores[i];
        const weight = Math.pow(0.95, i);
        totalWeight += weight;

        const modsList = Array.isArray(s.mods)
            ? s.mods.map(m => (typeof m === "string" ? m : m.acronym || "")).filter(Boolean)
            : (typeof s.mods === "string" ? s.mods.match(/.{1,2}/g) || [] : []);
        const upperMods = modsList.map(m => m.toUpperCase());
        const modsSet = new Set(upperMods);

        // ponytail: ponderación exponencial con decaimiento de PP (0.95^i) para reflejar la maestría real en mods sin sesgo de jugadas de relleno del fondo
        const gameplayMods = upperMods.filter(m => m !== "CL" && m !== "NM" && m !== "NF" && m !== "SD" && m !== "PF");
        if (gameplayMods.length === 0) nmWeight += weight;
        if (modsSet.has("DT") || modsSet.has("NC")) dtWeight += weight;
        if (modsSet.has("HT") || modsSet.has("DC")) htWeight += weight;
        if (modsSet.has("HR")) hrWeight += weight;
        if (modsSet.has("HD")) hdWeight += weight;
        if (modsSet.has("FL")) flWeight += weight;
        if (modsSet.has("EZ")) ezWeight += weight;

        let playSkills = {};
        let scaledRaw = {};

        if (normMode === "taiko") {
            const res = calculateTaikoSkillsForScore(s);
            playSkills = res.skills;
            scaledRaw = res.scaledRaw;
        } else if (normMode === "fruits") {
            const res = calculateCatchSkillsForScore(s);
            playSkills = res.skills;
            scaledRaw = res.scaledRaw;
        } else if (normMode === "mania") {
            const res = calculateManiaSkillsForScore(s);
            playSkills = res.skills;
            scaledRaw = res.scaledRaw;
            if (res.keymode) {
                keyCounts[res.keymode] = (keyCounts[res.keymode] || 0) + weight;
            }
        } else {
            // osu! Standard
            const pp = Number(s.pp || 0);
            const accuracy = Number(s.accuracy != null ? s.accuracy : 0.98);
            const accPct = accuracy <= 1 ? accuracy * 100 : accuracy;

            const isDT = modsSet.has("DT") || modsSet.has("NC");
            const isHT = modsSet.has("HT") || modsSet.has("DC");
            const isHR = modsSet.has("HR");
            const isHD = modsSet.has("HD");
            const isEZ = modsSet.has("EZ");
            const isFL = modsSet.has("FL");

            const bpm = Number(s.beatmap?.bpm || 180);
            const ar = Number(s.beatmap?.ar || 9.0);
            const od = Number(s.beatmap?.accuracy || 8.0);
            const circles = Number(s.beatmap?.count_circles || 0);
            const sliders = Number(s.beatmap?.count_sliders || 0);
            const stats = s.statistics || {};
            const totalHits = (stats.count_300 || 0) + (stats.count_100 || 0) + (stats.count_50 || 0) + (stats.count_miss || 0);
            const totalObj = Math.max(1, (circles + sliders) > 0 ? (circles + sliders) : totalHits);

            let effBPM = bpm * (isDT ? 1.5 : (isHT ? 0.75 : 1.0));
            const effLen = Math.max(20, Number(s.beatmap?.hit_length || 100)) / (isDT ? 1.5 : (isHT ? 0.75 : 1.0));

            let beats = (effLen / 60) * effBPM;
            let circlesPerBeat = beats > 0 ? (circles / beats) : 1.0;
            const circleRatio = circles / totalObj;

            // ponytail: Corrección de Half-BPM para mapas sincronizados a tempo lento (ej: Time Freeze, Orpheus a 105 BPM)
            if (effBPM < 140 && circlesPerBeat >= 1.45) {
                effBPM *= 2.0;
                beats = (effLen / 60) * effBPM;
                circlesPerBeat = beats > 0 ? (circles / beats) : 1.0;
            }

            const notesPerBeat = beats > 0 ? (totalObj / beats) : 1.5;

            // 1. Acc PP estimado
            let rawAccPP = estimateAccPP(od, accPct, totalObj, isHR, isEZ, isDT, isHT);
            rawAccPP = Math.min(rawAccPP, pp * 0.28);

            // 2. Strain PP total
            const strainPP = Math.max(1, Math.pow(Math.max(0, Math.pow(pp, 1.1) - Math.pow(rawAccPP, 1.1)), 1 / 1.1));

            // 3. Descomposición rítmica en Aim y Speed calibrada con sengo-pp
            // ponytail: formulación física continua basada en el intervalo dt entre notas (BPM efectivo y densidad rítmica).
            const bpmFactor = Math.max(0, (effBPM - 140) / 105);

            // Supresión en jump maps puros (cpb < 1.05): el strain de tapping decae cuadráticamente sin streams
            let jumpSuppression = 1.0;
            if (circlesPerBeat < 1.05) {
                jumpSuppression = Math.max(0.20, Math.pow(circlesPerBeat / 1.05, 1.4));
            }

            let baseSpeedPct = 0.05 + Math.max(0, (effBPM - 145) / 120) * 0.22;
            if (effLen >= 90 && totalObj >= 380 && circlesPerBeat >= 0.95 && !isHR) {
                baseSpeedPct = Math.max(baseSpeedPct, 0.22);
            }

            if (isHR) baseSpeedPct *= 0.80;
            if (isEZ && !isDT) baseSpeedPct *= 0.70;
            if (isHT) baseSpeedPct *= 0.40;

            const rhythmDensity = Math.max(0.20, Math.min(1.4, (circlesPerBeat - 0.40) / 0.85 + circleRatio * 0.35));

            let highBpmMultiplier = 1.0;
            if (effBPM > 220) {
                highBpmMultiplier += Math.pow((effBPM - 220) / 75, 1.25) * 0.70;
            }

            // ponytail: staminaBonus solo aplica a stream/speed maps de DT/NM a alto BPM, no a maratones HR de aim/consistencia
            const staminaBonus = (!isHR && circles >= 750 && effBPM >= 170 && circlesPerBeat >= 1.20)
                ? Math.min(0.20, (circles - 600) / 1400) * bpmFactor
                : 0;

            let speedFraction = (baseSpeedPct + (bpmFactor * 0.18 * rhythmDensity * highBpmMultiplier)) * jumpSuppression + staminaBonus;

            // Deathstreams en maratones EZ (ej: Ice Angel, Crimsonic dimension)
            const isEZStreamHeavy = isEZ && !isDT && circles >= 1500 && circleRatio >= 0.80 && effBPM >= 145;
            if (isEZStreamHeavy) {
                speedFraction = Math.max(speedFraction, 0.22);
            }

            // Mapas cortos de jump farm puros (<60s o <300 círculos)
            if (circles < 300 && effLen < 60 && circlesPerBeat < 1.15) {
                if (isDT) {
                    speedFraction = Math.max(0.12, Math.min(0.20, speedFraction * 0.65));
                } else {
                    speedFraction = Math.min(0.10, speedFraction * 0.45);
                }
            }
            if (isHR && circlesPerBeat < 1.10) {
                speedFraction = Math.min(0.10, speedFraction * 0.60);
            }

            // Mapas de slider jumps largos con baja proporción de círculos
            if (sliders >= 350 && circleRatio < 0.65) {
                speedFraction *= 0.75;
            }

            // Techo dinámico de speed strain (hasta 66% en mapas extremos de 330 BPM)
            const maxAllowed = Math.min(0.66, 0.35 + Math.max(0, (effBPM - 190) / 180) * 0.31);
            speedFraction = Math.max(0.04, Math.min(maxAllowed, speedFraction));

            let aimFraction = Math.max(0.25, 1.0 - (speedFraction * 0.72));
            if (isHR) aimFraction = Math.min(1.0, aimFraction + 0.06);
            if (isHD) aimFraction = Math.min(1.0, aimFraction + 0.02);
            if (isEZStreamHeavy) {
                aimFraction = 0.11;
            } else if (isEZ) {
                aimFraction = Math.max(0.15, aimFraction * 0.72);
            }

            // ponytail: Escalado de consistencia y longitud en Aim calibrado con sengo-pp (escala con totalObj)
            let aimConsistency = 1.0;
            if (totalObj >= 800) {
                aimConsistency = Math.min(1.25, 1.0 + Math.pow((totalObj - 800) / 1400, 0.75) * 0.22);
            } else if (totalObj < 400) {
                aimConsistency = Math.max(0.80, 0.80 + (totalObj / 400) * 0.20);
            }

            const rawAimPP = strainPP * aimFraction * aimConsistency;
            const rawSpeedPP = strainPP * speedFraction;

            // 4. Reading PP calibrado para todos los mods rankeables (HD, FL, EZ, HT, DT, HR, NM)
            const clockRate = isDT ? 1.5 : (isHT ? 0.75 : 1.0);
            let baseAR = ar;
            if (isHR) baseAR = Math.min(10, ar * 1.4);
            if (isEZ) baseAR = ar * 0.5;

            // Approach time exacto en milisegundos según el estándar de osu!
            const baseMs = baseAR <= 5 ? (1800 - 120 * baseAR) : (1200 - 150 * (baseAR - 5));
            const effMs = baseMs / clockRate;
            const effAR = effMs > 1200 ? ((1800 - effMs) / 120) : (5 + (1200 - effMs) / 150);

            const nps = totalObj / effLen;

            // Estrellas de lectura estimadas (readingStars):
            let estimatedReadingStars = 0.5;
            if (isEZ) {
                // En EZ la densidad es masiva; AR baja (<5) genera superposición densa de notas
                estimatedReadingStars = 3.2 + Math.max(0, 5.0 - effAR) * 0.18;
                if (isHD) estimatedReadingStars += 0.40;
                if (isHT) estimatedReadingStars += 0.35;
            } else if (isHD) {
                // Con Hidden las notas desaparecen mientras aparecen otras
                const densityFactor = Math.min(1.0, nps / 6.0);
                estimatedReadingStars = 1.6 + densityFactor * 0.9;
                if (effAR < 9.0) estimatedReadingStars += (9.0 - effAR) * 0.20;
                else if (effAR > 10.3) estimatedReadingStars = Math.max(0.7, estimatedReadingStars - (effAR - 10.3) * 0.45);
            } else if (effAR < 8.0) {
                // Baja AR sin EZ (ej: mapas clásicos viejos o AR baja con HT/NM)
                estimatedReadingStars = 0.9 + (8.0 - effAR) * 0.35;
                if (isHT) estimatedReadingStars += 0.30;
            } else {
                // Mapas normales NM/HR/DT (a mayor AR menor lectura de superposición)
                estimatedReadingStars = Math.max(0.3, 1.1 - Math.max(0, effAR - 9.0) * 0.30);
            }

            // Dificultad de Flashlight (FL): memorización y haz visual reducido calibrado con sengo-pp / osu!droid
            let estimatedFLStars = 0;
            if (isFL) {
                const baseDiff = Number(s.beatmap?.difficulty_rating || 5.0);
                const combo = Number(s.max_combo || totalObj);
                const comboFactor = Math.min(1.0, Math.log10(Math.max(10, combo)) / 3.0);
                estimatedFLStars = Math.min(2.5, 0.4 + (baseDiff * 0.18) * comboFactor + (isHD ? 0.30 : 0));
            }

            const effectiveReadingStars = Math.max(estimatedReadingStars, estimatedFLStars * 0.95);

            // Escalamiento exponencial a PP de lectura calibrado con sengo-pp:
            const lengthReadingBonus = Math.min(1.35, Math.pow(totalObj / 600, 0.25));
            const accMultiplier = Math.pow(Math.max(0.5, accPct / 100), 2.5);

            const rawReadingPP = Math.pow(effectiveReadingStars, 3.75) * 1.35 * lengthReadingBonus * accMultiplier;

            playSkills = {
                aim: mapToSkillCurve(rawAimPP / AIM_NERF),
                speed: mapToSkillCurve(rawSpeedPP / SPEED_NERF),
                acc: mapToSkillCurve(rawAccPP / ACC_NERF),
                reading: mapToSkillCurve(rawReadingPP / READING_NERF)
            };

            scaledRaw = {
                aim: rawAimPP / AIM_NERF,
                speed: rawSpeedPP / SPEED_NERF,
                acc: rawAccPP / ACC_NERF,
                reading: rawReadingPP / READING_NERF
            };
        }

        s.skills = playSkills;

        if (returnBreakdown) {
            scoredPlays.push({
                score: s,
                ...playSkills
            });
        }

        skillKeys.forEach(k => {
            rawSums[k] += (scaledRaw[k] || 0) * weight;
        });
    }

    const total = scores.length;
    const topPlayPP = Math.round(Number(scores[0]?.pp || 0));

    const weightDivisor = totalWeight > 0 ? totalWeight : total;
    const result = {
        topPlayPP,
        mode: normMode,
        skillKeys,
        modStats: {
            DT: Math.round((dtWeight / weightDivisor) * 100),
            HD: Math.round((hdWeight / weightDivisor) * 100),
            HR: Math.round((hrWeight / weightDivisor) * 100),
            NM: Math.round((nmWeight / weightDivisor) * 100),
            FL: Math.round((flWeight / weightDivisor) * 100),
            EZ: Math.round((ezWeight / weightDivisor) * 100),
            HT: Math.round((htWeight / weightDivisor) * 100)
        }
    };

    skillKeys.forEach(k => {
        const avg = totalWeight > 0 ? (rawSums[k] / totalWeight) : 35.0;
        result[k] = Number(mapToSkillCurve(avg).toFixed(2));
    });

    if (normMode === "mania") {
        const dominant = Object.entries(keyCounts).sort((a, b) => b[1] - a[1])[0];
        if (dominant) {
            result.keymodeInfo = {
                mode: dominant[0],
                pct: Math.round((dominant[1] / weightDivisor) * 100)
            };
        }
    }

    if (returnBreakdown) {
        skillKeys.forEach(k => {
            const capKey = k.charAt(0).toUpperCase() + k.slice(1);
            result[`top${capKey}`] = scoredPlays.slice().sort((a, b) => (b[k] || 0) - (a[k] || 0)).slice(0, 15);
        });
    }

    return result;
}

// ponytail: Cache en memoria con TTL de 5m y deduplicador in-flight para evitar procesar ~50 mapas con sengo-pp repetidamente
const skillsBreakdownCache = new Map();
const activeSkillsPromises = new Map();
const SKILLS_BREAKDOWN_TTL = 5 * 60 * 1000; // 5 minutos, paridad con TOP_SCORES_CACHE_TTL en OsuScoreModel

function setSkillsWithLimit(map, key, value, limit = 150) {
    if (map.size >= limit) {
        const firstKey = map.keys().next().value;
        map.delete(firstKey);
    }
    map.set(key, value);
}

function clearSkillsCache(userId = null) {
    if (!userId) {
        skillsBreakdownCache.clear();
        return;
    }
    const cleanId = String(userId).toLowerCase();
    for (const key of skillsBreakdownCache.keys()) {
        if (key.includes(`:${cleanId}:`) || key.startsWith(`${cleanId}:`)) {
            skillsBreakdownCache.delete(key);
        }
    }
}

/**
 * Realiza el desglose completo de habilidades para el comando .skills,
 * con caché en memoria (TTL 5m) y deduplicador concurrente para evitar cálculos repetitivos en CPU.
 */
async function analyzeSkillsBreakdown(scores, mode = "osu", options = {}) {
    if (!scores || scores.length === 0) {
        return _computeSkillsBreakdown(scores, mode);
    }

    // ponytail: Asignación analítica base instantánea (<0.2ms) para asegurar que todos los scores tengan s.skills
    if (Array.isArray(scores) && scores.length > 0) {
        analyzeSkills(scores, false, mode);
    }

    const opts = typeof options === "boolean" ? { force: options } : (options || {});
    const force = Boolean(opts.force || opts.forceRefresh);
    const userId = opts.userId || scores[0]?.user_id || scores[0]?.user?.id || scores[0]?.uid || scores[0]?.user?.username || "anon";
    const server = opts.server || scores[0]?.user?.server || (scores[0]?.droid_mods != null ? "droid" : "bancho");
    const topFingerprint = `${scores.length}_${scores[0]?.id || scores[0]?.pp || ''}_${scores[scores.length - 1]?.id || ''}`;
    const cacheKey = `${server}:${mode}:${userId}:${topFingerprint}`;

    if (!force) {
        const cached = skillsBreakdownCache.get(cacheKey);
        if (cached && (Date.now() - cached.timestamp) < SKILLS_BREAKDOWN_TTL) {
            if (Array.isArray(scores) && cached.scoreSkillsMap) {
                scores.forEach((s, idx) => {
                    if (!s) return;
                    const idKey = s.id ? `id:${s.id}` : null;
                    const bmKey = s.beatmap?.id ? `bm:${s.beatmap.id}` : null;
                    const skillData = (idKey && cached.scoreSkillsMap.get(idKey))
                        || (bmKey && cached.scoreSkillsMap.get(bmKey))
                        || cached.scoreSkillsMap.get(`idx:${idx}`);
                    if (skillData) {
                        s.skills = { ...skillData };
                    }
                });
            }
            return typeof globalThis.structuredClone === "function"
                ? globalThis.structuredClone(cached.data)
                : JSON.parse(JSON.stringify(cached.data));
        }

        if (activeSkillsPromises.has(cacheKey)) {
            const activeRes = await activeSkillsPromises.get(cacheKey);
            if (activeRes?.scoreSkillsMap && Array.isArray(scores)) {
                scores.forEach((s, idx) => {
                    if (!s) return;
                    const idKey = s.id ? `id:${s.id}` : null;
                    const bmKey = s.beatmap?.id ? `bm:${s.beatmap.id}` : null;
                    const skillData = (idKey && activeRes.scoreSkillsMap.get(idKey))
                        || (bmKey && activeRes.scoreSkillsMap.get(bmKey))
                        || activeRes.scoreSkillsMap.get(`idx:${idx}`);
                    if (skillData) s.skills = { ...skillData };
                });
            }
            if (activeRes?.result) {
                return typeof globalThis.structuredClone === "function"
                    ? globalThis.structuredClone(activeRes.result)
                    : JSON.parse(JSON.stringify(activeRes.result));
            }
        }
    }

    let resolveActivePromise;
    const p = new Promise(resolve => { resolveActivePromise = resolve; });
    activeSkillsPromises.set(cacheKey, p);

    try {
        const result = await _computeSkillsBreakdown(scores, mode);
        const scoreSkillsMap = new Map();
        if (Array.isArray(scores)) {
            scores.forEach((s, idx) => {
                if (s && s.skills) {
                    const skillCopy = { ...s.skills };
                    if (s.id) scoreSkillsMap.set(`id:${s.id}`, skillCopy);
                    if (s.beatmap?.id) scoreSkillsMap.set(`bm:${s.beatmap.id}`, skillCopy);
                    scoreSkillsMap.set(`idx:${idx}`, skillCopy);
                }
            });
        }
        setSkillsWithLimit(skillsBreakdownCache, cacheKey, {
            data: result,
            scoreSkillsMap,
            timestamp: Date.now()
        }, 150);
        resolveActivePromise({ result, scoreSkillsMap });
        return typeof globalThis.structuredClone === "function"
            ? globalThis.structuredClone(result)
            : JSON.parse(JSON.stringify(result));
    } catch (err) {
        resolveActivePromise(null);
        throw err;
    } finally {
        activeSkillsPromises.delete(cacheKey);
    }
}

async function _computeSkillsBreakdown(scores, mode = "osu") {
    const base = analyzeSkills(scores, true, mode);
    const skillKeys = base.skillKeys || ["aim", "speed", "acc", "reading"];
    if (!scores || scores.length === 0) {
        const emptyResult = { ...base, averageStars: {} };
        skillKeys.forEach(k => {
            const capKey = k.charAt(0).toUpperCase() + k.slice(1);
            emptyResult[`top${capKey}`] = [];
            emptyResult.averageStars[k] = 0;
        });
        return emptyResult;
    }

    const { getBeatmap, getBeatmap_osu } = require('../commands/utils/osu.js');
    const ppEngine = require('../utils/ppEngine.js');
    const engine = ppEngine.getEngine();

    const AIM_NERF = 3.7;
    const SPEED_NERF = 2.5;
    const ACC_NERF = 1.1;
    const READING_NERF = 2.4;

    // Recolectar candidatos: Top 15 por habilidad analítica + Top 25 jugadas por PP global
    // ponytail: Pool unificado de candidatos para paridad 1:1 total entre .skills y .skills -top
    const isDroid = (scores[0]?.user?.server === 'droid') || (base.mode === 'osu' && scores[0]?.droid_mods != null);
    const candidateScoreMap = new Map();

    if (isDroid) {
        // Para osu!droid (donde el top es de 50 jugadas), evaluar todas para paridad absoluta
        scores.forEach(s => {
            const key = s.beatmap?.checksum || s.beatmap?.id || s.id;
            if (key && s) candidateScoreMap.set(key, s);
        });
    } else {
        skillKeys.forEach(k => {
            const capKey = k.charAt(0).toUpperCase() + k.slice(1);
            (base[`top${capKey}`] || []).slice(0, 15).forEach(item => {
                const sc = item.score;
                const key = sc?.beatmap?.id;
                if (key && sc) {
                    candidateScoreMap.set(key, sc);
                }
            });
        });
        scores.slice(0, 25).forEach(s => {
            const key = s.beatmap?.id;
            if (key && s) candidateScoreMap.set(key, s);
        });
    }

    const MODE_INT = { osu: 0, taiko: 1, fruits: 2, catch: 2, ctb: 2, mania: 3 };
    const targetModeInt = MODE_INT[base.mode] ?? 0;

    const calculatedData = new Map();

    const DROID_NERFS = {
        aim: 2.8,
        speed: 2.0,
        acc: 1.2,
        reading: 1.9
    };

    if (isDroid) {
        // ponytail: Motor nativo oficial de dificultad y PP táctil para osu!droid (@rian8337 v4)
        const droidEngine = require('../utils/droidDifficultyEngine.js');
        const BeatmapModel = require('../models/BeatmapModel.js');
        const fs = require('fs');

        const md5List = Array.from(candidateScoreMap.values())
            .map(s => s.beatmap?.checksum)
            .filter(Boolean);
        const beatmapMap = await BeatmapModel.lookupBeatmapsByMD5Batch(md5List);

        await Promise.all(Array.from(candidateScoreMap.entries()).map(async ([key, score]) => {
            try {
                let bInfo = score.beatmap?.id ? score.beatmap : null;
                if (!bInfo?.id && score.beatmap?.checksum) {
                    const cleanMd5 = String(score.beatmap.checksum).trim().toLowerCase();
                    bInfo = beatmapMap.get(cleanMd5) || await BeatmapModel.lookupBeatmapByMD5(cleanMd5);
                    if (bInfo) {
                        score.beatmap.id = bInfo.id;
                        score.beatmap.beatmapset_id = bInfo.beatmapset_id;
                        score.beatmap.difficulty_rating = bInfo.difficulty_rating;
                        score.beatmap.bpm = bInfo.bpm;
                        score.beatmap.ar = bInfo.ar;
                        score.beatmap.accuracy = bInfo.accuracy;
                        score.beatmap.cs = bInfo.cs;
                        score.beatmap.count_circles = bInfo.count_circles;
                        score.beatmap.count_sliders = bInfo.count_sliders;
                    }
                }

                if (score.beatmap?.beatmapset_id && score.beatmap?.id) {
                    const filePath = await BeatmapModel.downloadBeatmapOsuFile(score.beatmap.beatmapset_id, score.beatmap.id, bInfo);
                    if (filePath && fs.existsSync(filePath)) {
                        const osuContent = fs.readFileSync(filePath, 'utf8');
                        const droidSkills = droidEngine.calculateDroidScoreSkills(osuContent, score, String(score.beatmap.id));

                        calculatedData.set(key, {
                            stars: droidSkills.stars,
                            aim: mapToSkillCurve(droidSkills.aimPP / DROID_NERFS.aim),
                            speed: mapToSkillCurve(droidSkills.speedPP / DROID_NERFS.speed),
                            acc: mapToSkillCurve(droidSkills.accPP / DROID_NERFS.acc),
                            reading: mapToSkillCurve(droidSkills.readingPP / DROID_NERFS.reading),
                            aimPP: droidSkills.aimPP,
                            speedPP: droidSkills.speedPP,
                            accPP: droidSkills.accPP,
                            readingPP: droidSkills.readingPP
                        });
                        return;
                    }
                }
            } catch (err) {
                // Fallback analítico manejado abajo
            }

            calculatedData.set(key, {
                stars: Number(score.beatmap?.difficulty_rating || 0),
                aim: score.skills?.aim || 0,
                speed: score.skills?.speed || 0,
                acc: score.skills?.acc || 0,
                reading: score.skills?.reading || 0
            });
        }));
    } else {
        await Promise.all(Array.from(candidateScoreMap.entries()).map(async ([bmId, score]) => {
            try {
                const beatmap = await getBeatmap(bmId);
                const map = await getBeatmap_osu(score.beatmap.beatmapset_id, bmId, beatmap);
                if (targetModeInt !== 0 && typeof map.convert === "function") {
                    map.convert(targetModeInt);
                }
                const modsList = Array.isArray(score.mods)
                    ? score.mods.map(m => (typeof m === "string" ? m : m.acronym || "")).filter(m => m !== "CL" && Boolean(m))
                    : (typeof score.mods === "string" ? score.mods.match(/.{1,2}/g) || [] : []);
                const diffAttrs = new engine.Difficulty({ mods: modsList, lazer: true, mode: targetModeInt }).calculate(map);

                const playData = {
                    stars: diffAttrs.stars
                };

                // ponytail: Para osu! standard, calculamos exactamente el Aim, Speed, Acc y Reading PP reales con sengo-pp
                if (targetModeInt === 0) {
                    const perf = new engine.Performance({
                        mods: modsList,
                        lazer: true,
                        mode: targetModeInt,
                        combo: score.max_combo,
                        accuracy: typeof score.accuracy === "number" && score.accuracy <= 1 ? score.accuracy * 100 : (score.accuracy || 100)
                    }).calculate(diffAttrs);

                    playData.aim = mapToSkillCurve(perf.ppAim / AIM_NERF);
                    playData.speed = mapToSkillCurve(perf.ppSpeed / SPEED_NERF);
                    playData.acc = mapToSkillCurve(perf.ppAcc / ACC_NERF);
                    playData.speedPP = perf.ppSpeed;
                    playData.aimPP = perf.ppAim;
                    playData.accPP = perf.ppAcc;

                    // ponytail: Soporte nativo para Reading y Flashlight de sengo-pp en todos los mods rankeables (EZ, FL, HD, HT, DT, HR)
                    const sengoReadingPP = Math.max(perf.ppReading || 0, (perf.ppFlashlight || 0));
                    playData.reading = mapToSkillCurve(sengoReadingPP / READING_NERF);
                    playData.readingPP = sengoReadingPP;
                    playData.readingStars = diffAttrs.readingStars || diffAttrs.flashlightStars || 0;
                }

                calculatedData.set(bmId, playData);
                map.free();
            } catch (err) {
                calculatedData.set(bmId, {
                    stars: Number(score.beatmap?.difficulty_rating || 0)
                });
            }
        }));
    }

    const allEvaluated = [];
    candidateScoreMap.forEach((sc, key) => {
        const sengo = calculatedData.get(key);
        const item = {
            score: sc,
            aim: sengo?.aim ?? sc.skills?.aim ?? 0,
            speed: sengo?.speed ?? sc.skills?.speed ?? 0,
            acc: sengo?.acc ?? sc.skills?.acc ?? 0,
            reading: sengo?.reading ?? sc.skills?.reading ?? 0,
            stars: sengo?.stars ?? Number(sc.beatmap?.difficulty_rating || 0)
        };
        // ponytail: Asignar valores exactos de motor al score para paridad 1:1 con .skills -top
        if (sengo) {
            if (!sc.skills) sc.skills = {};
            if (sengo.aim != null) sc.skills.aim = sengo.aim;
            if (sengo.speed != null) sc.skills.speed = sengo.speed;
            if (sengo.acc != null) sc.skills.acc = sengo.acc;
            if (sengo.reading != null) sc.skills.reading = sengo.reading;
            if (sengo.aimPP != null) sc.skills.aimPP = sengo.aimPP;
            if (sengo.speedPP != null) sc.skills.speedPP = sengo.speedPP;
            if (sengo.accPP != null) sc.skills.accPP = sengo.accPP;
            if (sengo.readingPP != null) sc.skills.readingPP = sengo.readingPP;
        }
        if (targetModeInt !== 0 && !isDroid && sc.skills) {
            Object.assign(item, sc.skills);
        }
        allEvaluated.push(item);
    });

    const avgStars = (list) => {
        if (!list || list.length === 0) return 0;
        const sum = list.reduce((acc, curr) => acc + (curr.stars || 0), 0);
        return Number((sum / list.length).toFixed(2));
    };

    const finalResult = {
        ...base,
        averageStars: {}
    };

    skillKeys.forEach(k => {
        const capKey = k.charAt(0).toUpperCase() + k.slice(1);
        const sorted = allEvaluated
            .slice()
            .sort((a, b) => (b[k] || 0) - (a[k] || 0))
            .slice(0, 3);
        finalResult[`top${capKey}`] = sorted;
        finalResult.averageStars[k] = avgStars(sorted);
    });

    // ponytail: Recalcular promedios ponderados con mapToSkillCurve(avgRaw) (paridad matemática con Bancho) sobre el motor nativo de osu!droid
    if (isDroid) {
        const realRawSums = {};
        const realWeights = {};
        skillKeys.forEach(k => {
            realRawSums[k] = 0;
            realWeights[k] = 0;
        });

        scores.forEach((s, idx) => {
            const weight = Math.pow(0.95, idx);
            skillKeys.forEach(k => {
                const rawPP = s.skills?.[`${k}PP`];
                const nerf = DROID_NERFS[k];
                if (rawPP != null && nerf) {
                    realRawSums[k] += (rawPP / nerf) * weight;
                    realWeights[k] += weight;
                }
            });
        });

        skillKeys.forEach(k => {
            if (realWeights[k] > 0) {
                finalResult[k] = Number(mapToSkillCurve(realRawSums[k] / realWeights[k]).toFixed(2));
            }
        });
    }

    return finalResult;
}

/**
 * Analiza el perfil de push/choke y precisión del jugador sobre sus top scores.
 * Determina:
 * - targetPushAcc: meta de accuracy entre su promedio y la media de su máximo en esos mapas,
 *   para instigar a que pushee sin sentirse incómodo.
 * - isChokePusher: detecta jugadores que juegan dificultades más altas sin buscar necesariamente FCs perfectos.
 * - pushStars: estrellas promedio de las dificultades altas que el jugador suele pushear.
 */
/**
 * ponytail: Estima la dificultad efectiva de un play con mods (DT, HR, EZ, etc.) usando
 * multiplicadores físicos calibrados y anclaje por PP según la curva real de rendimiento de osu!.
 */
function estimateScoreEffectiveStars(score, gamemode = 'osu') {
    const baseSR = Number(score.beatmap?.difficulty_rating || 0);
    if (baseSR <= 0 && !score.pp) return 5.0;

    const modsList = Array.isArray(score.mods)
        ? score.mods.map(m => (typeof m === "string" ? m : m.acronym || "")).filter(Boolean)
        : (typeof score.mods === "string" ? score.mods.match(/.{1,2}/g) || [] : []);

    const isDT = modsList.includes('DT') || modsList.includes('NC');
    const isHR = modsList.includes('HR');
    const isEZ = modsList.includes('EZ');
    const isHD = modsList.includes('HD');
    const isHT = modsList.includes('HT') || modsList.includes('DC');
    const pp = Number(score.pp || 0);

    let modMult = 1.0;
    if (isDT) modMult *= 1.35;
    if (isHR) modMult *= 1.06;
    if (isHT) modMult *= 0.75;
    if (isEZ) {
        if (isDT) modMult *= 0.90;
        else modMult *= 0.88;
    } else if (isHD && !isDT && !isHR) {
        modMult *= 1.04;
    }

    const modEstimatedSR = (baseSR > 0 ? baseSR : 5.0) * modMult;

    if (pp > 30) {
        const rawAcc = Number(score.accuracy != null ? score.accuracy : 0.98);
        const acc = rawAcc <= 1 ? rawAcc : rawAcc / 100;
        const accWeight = Math.pow(Math.max(0.7, acc), 2.5);
        // ponytail: Curva física calibrada en osu! standard (~500pp equivale a ~7.2★ FC, ~300pp a ~5.9★)
        const ppImpliedSR = Math.pow(pp / (1.35 * accWeight), 1 / 3.05);
        return Number(((modEstimatedSR * 0.45) + (ppImpliedSR * 0.55)).toFixed(2));
    }

    return Number(modEstimatedSR.toFixed(2));
}

function analyzePlayerPushProfile(topScores, gamemode = "osu") {
    if (!Array.isArray(topScores) || topScores.length === 0) {
        return {
            avgAcc: 0.98,
            maxAcc: 1.0,
            targetPushAcc: 0.985,
            nonFcRate: 0.5,
            isChokePusher: false,
            avgPlayedStars: 5.0,
            pushStars: 5.5,
            fcStars: 5.0,
            weightedAvgBpm: 180,
            comfortBpm: 190
        };
    }

    let totalWeight = 0;
    let weightedAccSum = 0;
    let weightedBpmSum = 0;
    let weightedSrSum = 0;

    let fcWeightedSrSum = 0;
    let fcTotalWeight = 0;
    let nonFcWeight = 0;

    const allAccs = [];
    const chokePlays = [];
    const bpmItems = [];
    const srItems = [];
    const fcSrItems = [];

    topScores.forEach((s, i) => {
        // ponytail: decaimiento exponencial oficial de osu! (0.95^i) para priorizar las mejores plays del jugador
        const weight = Math.pow(0.95, i);
        totalWeight += weight;

        const rawAcc = Number(s.accuracy != null ? s.accuracy : 0.98);
        const acc = rawAcc <= 1 ? rawAcc : rawAcc / 100;
        weightedAccSum += acc * weight;
        allAccs.push(acc);

        const modsList = Array.isArray(s.mods)
            ? s.mods.map(m => (typeof m === 'string' ? m : m.acronym || '')).filter(Boolean)
            : (typeof s.mods === 'string' ? s.mods.match(/.{1,2}/g) || [] : []);
        const isDT = modsList.includes('DT') || modsList.includes('NC');
        const isHT = modsList.includes('HT') || modsList.includes('DC');
        const clock = isDT ? 1.5 : (isHT ? 0.75 : 1.0);
        const bpm = Math.round(Number(s.beatmap?.bpm || 180) * clock);
        weightedBpmSum += bpm * weight;
        bpmItems.push({ bpm, weight });

        const sr = estimateScoreEffectiveStars(s, gamemode);
        if (sr > 0) {
            weightedSrSum += sr * weight;
            srItems.push({ sr, weight, score: s });
        }

        const misses = Number(s.statistics?.miss ?? s.statistics?.count_miss ?? 0);
        const isPerfect = s.perfect === true || s.legacy_perfect === true;
        const rank = s.rank || '';
        const isCleanFc = (misses === 0 || isPerfect) && !['B', 'C', 'D'].includes(rank);
        const isNearFc = misses <= 1 && !['C', 'D'].includes(rank);

        if (isCleanFc) {
            fcWeightedSrSum += sr * weight;
            fcTotalWeight += weight;
            fcSrItems.push({ sr, weight });
        } else if (isNearFc) {
            fcWeightedSrSum += sr * (weight * 0.7);
            fcTotalWeight += (weight * 0.7);
            fcSrItems.push({ sr: sr * 0.98, weight: weight * 0.7 });
            nonFcWeight += weight * 0.3;
            chokePlays.push({ acc, score: s });
        } else {
            nonFcWeight += weight;
            chokePlays.push({ acc, score: s });
        }
    });

    const divisor = totalWeight > 0 ? totalWeight : 1;
    const weightedAvgAcc = weightedAccSum / divisor;
    const weightedAvgBpm = weightedBpmSum / divisor;
    const weightedAvgPlayedStars = weightedSrSum / divisor;
    const nonFcRate = nonFcWeight / divisor;
    const isChokePusher = nonFcRate >= 0.55;

    // Percentil 85 ponderado de BPM en top plays para determinar el confort real del jugador
    bpmItems.sort((a, b) => a.bpm - b.bpm);
    let accumBpmW = 0;
    let comfortBpm = weightedAvgBpm;
    for (const it of bpmItems) {
        accumBpmW += it.weight;
        if (accumBpmW >= divisor * 0.85) {
            comfortBpm = it.bpm;
            break;
        }
    }

    // Push Stars (percentil 85 ponderado de SR jugado en dificultades altas)
    srItems.sort((a, b) => a.sr - b.sr);
    let accumSrW = 0;
    let pushStars = weightedAvgPlayedStars;
    for (const it of srItems) {
        accumSrW += it.weight;
        if (accumSrW >= divisor * 0.85) {
            pushStars = it.sr;
            break;
        }
    }

    // FC Stars: techo de consistencia real basado en jugadas limpias
    let fcStars = weightedAvgPlayedStars - 0.3;
    if (fcTotalWeight > 0.5) {
        fcSrItems.sort((a, b) => a.sr - b.sr);
        let accumFcW = 0;
        let p80Fc = fcSrItems[0].sr;
        for (const it of fcSrItems) {
            accumFcW += it.weight;
            if (accumFcW >= fcTotalWeight * 0.80) {
                p80Fc = it.sr;
                break;
            }
        }
        // Penalización proporcional para choke pushers que rara vez fcean
        const consistencyPenalty = isChokePusher ? (nonFcRate - 0.45) * 0.6 : 0;
        fcStars = Math.max(p80Fc - consistencyPenalty, weightedAvgPlayedStars - (isChokePusher ? 0.7 : 0.3));
    } else {
        fcStars = Math.max(3.0, pushStars - 1.2);
    }
    // ponytail: fcStars no debe exceder pushStars pero sin tope rígido artificial que fije chokeGap en 0.25★
    fcStars = Math.min(fcStars, pushStars);

    allAccs.sort((a, b) => a - b);
    const maxAcc = allAccs[allAccs.length - 1] || 1.0;
    let targetPushAcc;
    if (isChokePusher && chokePlays.length >= 5) {
        const chokeAccs = chokePlays.map(p => p.acc).sort((a, b) => a - b);
        const chokeAvg = chokeAccs.reduce((a, b) => a + b, 0) / chokeAccs.length;
        const chokeP85 = chokeAccs[Math.floor(chokeAccs.length * 0.85)] || chokeAccs[chokeAccs.length - 1];
        targetPushAcc = Number((chokeAvg + (chokeP85 - chokeAvg) * 0.50).toFixed(4));
    } else {
        const p85Acc = allAccs[Math.floor(allAccs.length * 0.85)] || maxAcc;
        targetPushAcc = Number((weightedAvgAcc + (p85Acc - weightedAvgAcc) * 0.45).toFixed(4));
    }

    return {
        avgAcc: Number(weightedAvgAcc.toFixed(4)),
        maxAcc: Number(maxAcc.toFixed(4)),
        targetPushAcc: Math.min(1.0, Math.max(0.85, targetPushAcc)),
        nonFcRate: Number(nonFcRate.toFixed(2)),
        isChokePusher,
        avgPlayedStars: Number(weightedAvgPlayedStars.toFixed(2)),
        pushStars: Number(pushStars.toFixed(2)),
        fcStars: Number(fcStars.toFixed(2)),
        weightedAvgBpm: Math.round(weightedAvgBpm),
        comfortBpm: Math.round(comfortBpm)
    };
}

/**
 * Estima las métricas cinéticas y requerimientos mecánicos de un mapa candidato.
 * Funciona con los campos estándar de base de datos o API (bpm, hit_length, max_combo, ar, od, cs).
 */
function estimateMapSkills(map, activeMod = "NM", gamemode = "osu") {
    const isDT = activeMod.includes("DT") || activeMod.includes("NC");
    const isHT = activeMod.includes("HT") || activeMod.includes("DC");
    const isHR = activeMod.includes("HR");
    const isEZ = activeMod.includes("EZ");
    const isHD = activeMod.includes("HD");
    const isFL = activeMod.includes("FL");

    const bpm = Number(map.bpm || 180);
    const effBPM = bpm * (isDT ? 1.5 : (isHT ? 0.75 : 1.0));
    const hitLength = Math.max(20, Number(map.hit_length || map.total_length || 100)) / (isDT ? 1.5 : (isHT ? 0.75 : 1.0));
    const maxCombo = Number(map.max_combo || 500);

    const beats = (hitLength / 60) * effBPM;
    const notesPerBeat = beats > 0 ? (maxCombo / beats) : 1.5;

    const tags = ((map.user_tags || []).concat(map.tags || [])).map(t => String(t).toLowerCase());
    const hasStreamTag = tags.some(t => t.includes('stream') || t.includes('speed') || t.includes('burst') || t.includes('stamina'));
    const hasJumpTag = tags.some(t => t.includes('jump') || t.includes('aim') || t.includes('cross-screen'));

    const clockRate = isDT ? 1.5 : (isHT ? 0.75 : 1.0);

    let baseAR = Number(map.ar != null ? map.ar : 9.0);
    if (isHR) baseAR = Math.min(10.0, baseAR * 1.4);
    else if (isEZ) baseAR *= 0.5;
    const baseArMs = baseAR <= 5 ? (1800 - 120 * baseAR) : (1200 - 150 * (baseAR - 5));
    const effArMs = baseArMs / clockRate;
    const effAR = effArMs > 1200 ? ((1800 - effArMs) / 120) : (5 + (1200 - effArMs) / 150);

    let baseOD = Number(map.od != null ? map.od : (map.accuracy != null ? map.accuracy : 8.0));
    if (isHR) baseOD = Math.min(10.0, baseOD * 1.4);
    else if (isEZ) baseOD *= 0.5;
    const baseOdMs = 80 - 6 * baseOD;
    const effOdMs = baseOdMs / clockRate;
    const effOD = Math.max(0, Math.min(11.1, (80 - effOdMs) / 6));

    let cs = Number(map.cs != null ? map.cs : 4.0);
    const effCS = isHR ? Math.min(10.0, cs * 1.3) : (isEZ ? cs * 0.5 : cs);

    let hp = Number(map.drain != null ? map.drain : (map.hp != null ? map.hp : 5.0));
    const effHP = isHR ? Math.min(10.0, hp * 1.4) : (isEZ ? hp * 0.5 : hp);

    const normMode = (gamemode || "osu").toLowerCase();

    if (normMode === "taiko") {
        // Exigencia de Taiko: Densidad rítmica, BPM y color switching
        const density = maxCombo / Math.max(1, hitLength);
        const staminaReq = Math.min(100, Math.max(10, (effBPM - 150) * 0.6 + density * 8));
        const colorReq = Math.min(100, Math.max(10, density * 12 + (isHD ? 15 : 0)));
        return {
            mode: "taiko",
            effBPM: Math.round(effBPM),
            effOD: Number(effOD.toFixed(1)),
            density: Number(density.toFixed(2)),
            staminaReq: Math.round(staminaReq),
            colorReq: Math.round(colorReq)
        };
    } else if (normMode === "fruits" || normMode === "catch" || normMode === "ctb") {
        // Exigencia de Catch: Escala de plato y saltos rápidos (hyperdashes)
        const cs = Number(map.cs || 4.0);
        const effCS = isHR ? Math.min(10, cs * 1.3) : (isEZ ? cs * 0.5 : cs);
        const speedFactor = Math.max(0, Math.min(100, (effBPM - 160) * 0.7 + (notesPerBeat * 15)));
        const movementReq = Math.min(100, Math.max(10, effCS * 12 + speedFactor * 0.5));
        return {
            mode: "fruits",
            effBPM: Math.round(effBPM),
            effAR: Number(effAR.toFixed(1)),
            effCS: Number(effCS.toFixed(1)),
            movementReq: Math.round(movementReq),
            speedReq: Math.round(speedFactor)
        };
    } else if (normMode === "mania") {
        // Exigencia de Mania: Keymode (4K, 7K), NPS y Long Notes
        const cs = Math.round(Number(map.cs || 4));
        const nps = maxCombo / hitLength;
        const streamReq = Math.min(100, Math.max(10, nps * 9));
        return {
            mode: "mania",
            keymode: `${cs}K`,
            effBPM: Math.round(effBPM),
            nps: Number(nps.toFixed(2)),
            streamReq: Math.round(streamReq),
            effOD: Number(effOD.toFixed(1))
        };
    }

    // osu! Standard
    let streamDensity = Math.max(0, Math.min(1.0, (notesPerBeat - 1.40) / 0.80));
    if (hasStreamTag) streamDensity = Math.min(1.0, streamDensity + 0.3);
    if (hasJumpTag && !hasStreamTag) streamDensity = Math.max(0, streamDensity - 0.25);

    const bpmFactor = Math.max(0, Math.min(1.0, (effBPM - 160) / 80));
    const speedDominance = Math.max(0, Math.min(1.0, (streamDensity * 0.65) + (bpmFactor * 0.35)));

    let readingRequirement = 45;
    if (isHD) readingRequirement += 15;
    if (isEZ) readingRequirement += 30;
    if (isFL) readingRequirement += 35;
    if (effAR < 8.5) readingRequirement += (8.5 - effAR) * 8;
    if (effAR > 10.2) readingRequirement += (effAR - 10.2) * 12;

    return {
        mode: "osu",
        speedDominance: Number(speedDominance.toFixed(3)),
        streamDensity: Number(streamDensity.toFixed(3)),
        notesPerBeat: Number(notesPerBeat.toFixed(2)),
        effBPM: Math.round(effBPM),
        effAR: Number(effAR.toFixed(1)),
        effOD: Number(effOD.toFixed(1)),
        effCS: Number(effCS.toFixed(1)),
        effHP: Number(effHP.toFixed(1)),
        readingReq: Math.min(100, Math.round(readingRequirement)),
        stars: Number(map.stars || 5.0)
    };
}

/**
 * Guarda o actualiza las métricas de habilidad analítica de un usuario en Supabase.
 * @param {object} params Datos del usuario y resultado del desglose de habilidades
 * @returns {Promise<object>} Resultado de la operación
 */
async function saveUserSkills({ osuUser, skillsBreakdown, gamemode, discordId = null }) {
    try {
        const { getSupabaseClient } = require("../db/database.js");
        const supabase = getSupabaseClient();
        if (!supabase) {
            console.warn("[SkillsModel.saveUserSkills] Cliente de Supabase no disponible");
            return { success: false, error: "Supabase client not available" };
        }

        const osuId = osuUser.server === 'droid' ? `droid_${osuUser.id}` : String(osuUser.id || osuUser.osu_id);
        const username = osuUser.username || "Desconocido";
        const rawCountry = osuUser.country_code || osuUser.country?.code || "XX";
        const countryCode = String(rawCountry).toUpperCase();
        const mode = gamemode || skillsBreakdown?.mode || osuUser.playmode || "osu";

        const stats = osuUser.statistics || {};
        const pp = Number(stats.pp != null ? stats.pp : (osuUser.pp || 0));
        const globalRank = Number(stats.global_rank != null ? stats.global_rank : (osuUser.global_rank || 0));
        const countryRank = Number(
            stats.country_rank != null ? stats.country_rank
                : (stats.rank?.country != null ? stats.rank.country : (osuUser.country_rank || 0))
        );

        const aim = Number(skillsBreakdown?.aim || 0);
        const speed = Number(skillsBreakdown?.speed || 0);
        const acc = Number(skillsBreakdown?.acc || 0);
        const reading = Number(skillsBreakdown?.reading || 0);
        const stamina = Number(skillsBreakdown?.stamina || 0);
        const topPlayPP = Number(skillsBreakdown?.topPlayPP || 0);

        const record = {
            osu_id: osuId,
            discord_id: discordId ? String(discordId) : null,
            username,
            country_code: countryCode,
            gamemode: mode,
            pp,
            global_rank: globalRank,
            country_rank: countryRank,
            aim,
            speed,
            acc,
            reading,
            stamina,
            top_play_pp: topPlayPP,
            skills_data: {
                modStats: skillsBreakdown?.modStats || {},
                averageStars: skillsBreakdown?.averageStars || {},
                keymodeInfo: skillsBreakdown?.keymodeInfo || null
            },
            updated_at: new Date().toISOString()
        };

        const { data, error } = await supabase
            .from("user_skills")
            .upsert(record, { onConflict: "osu_id,gamemode" })
            .select()
            .maybeSingle();

        if (error) {
            console.error(`[SkillsModel.saveUserSkills] Error al guardar habilidades de ${username}:`, error.message);
            return { success: false, error: error.message };
        }

        try {
            const { updateCachedUser } = require("./TwinModel.js");
            if (data && typeof updateCachedUser === "function") {
                updateCachedUser(data);
            }
        } catch {
            // Silenciar si TwinModel no está disponible
        }

        return { success: true, data };
    } catch (err) {
        console.error("[SkillsModel.saveUserSkills] Error inesperado:", err.message);
        return { success: false, error: err.message };
    }
}

/**
 * Consulta la tabla de clasificación de habilidades por país en Supabase.
 * @param {object} params Filtros de país, modo, habilidad y paginación
 * @returns {Promise<object>} Lista de jugadores y conteo total
 */
async function getCountrySkillsLeaderboard({ countryCode = "VE", gamemode = "osu", skill = "aim", server = "bancho", limit = 10, offset = 0 } = {}) {
    try {
        const { getSupabaseClient } = require("../db/database.js");
        const supabase = getSupabaseClient();
        if (!supabase) {
            return { players: [], totalCount: 0, error: "Supabase client not available" };
        }

        const validSkills = ["aim", "speed", "acc", "reading", "stamina", "pp"];
        const normalizedSkill = validSkills.includes(skill?.toLowerCase()) ? skill.toLowerCase() : "aim";
        const normalizedCountry = String(countryCode || "VE").trim().toUpperCase();
        const normalizedMode = server === "droid" ? "osu" : String(gamemode || "osu").trim().toLowerCase();

        let query = supabase
            .from("user_skills")
            .select("*", { count: "exact" })
            .eq("country_code", normalizedCountry)
            .eq("gamemode", normalizedMode)
            .gt("pp", 0);

        if (server === "droid") {
            query = query.like("osu_id", "droid_%");
        } else {
            query = query.not("osu_id", "like", "droid_%").gt("country_rank", 0);
        }

        const { data, count, error } = await query
            .order(normalizedSkill, { ascending: false })
            .range(offset, offset + limit - 1);

        if (error) {
            console.error("[SkillsModel.getCountrySkillsLeaderboard] Error al consultar leaderboard:", error.message);
            return { players: [], totalCount: 0, error: error.message };
        }

        return {
            players: data || [],
            totalCount: count || 0,
            countryCode: normalizedCountry,
            gamemode: normalizedMode,
            skill: normalizedSkill
        };
    } catch (err) {
        console.error("[SkillsModel.getCountrySkillsLeaderboard] Error inesperado:", err.message);
        return { players: [], totalCount: 0, error: err.message };
    }
}

/**
 * Consulta la tabla de clasificación de habilidades para los jugadores de un servidor.
 * @param {object} params Filtros de IDs de osu!, modo, habilidad y paginación
 * @returns {Promise<object>} Lista de jugadores y conteo total
 */
async function getServerSkillsLeaderboard({ osuIds = [], gamemode = "osu", skill = "aim", limit = 10, offset = 0 } = {}) {
    try {
        const { getSupabaseClient } = require("../db/database.js");
        const supabase = getSupabaseClient();
        if (!supabase) {
            return { players: [], totalCount: 0, error: "Supabase client not available" };
        }

        const cleanOsuIds = Array.from(new Set((osuIds || []).map(id => String(id)).filter(Boolean)));
        const validSkills = ["aim", "speed", "acc", "reading", "stamina", "pp"];
        const normalizedSkill = validSkills.includes(skill?.toLowerCase()) ? skill.toLowerCase() : "aim";
        const normalizedMode = String(gamemode || "osu").trim().toLowerCase();

        if (cleanOsuIds.length === 0) {
            return {
                players: [],
                totalCount: 0,
                gamemode: normalizedMode,
                skill: normalizedSkill
            };
        }

        const { data, count, error } = await supabase
            .from("user_skills")
            .select("*", { count: "exact" })
            .in("osu_id", cleanOsuIds)
            .eq("gamemode", normalizedMode)
            .gt("pp", 0)
            .order(normalizedSkill, { ascending: false })
            .range(offset, offset + limit - 1);

        if (error) {
            console.error("[SkillsModel.getServerSkillsLeaderboard] Error al consultar leaderboard:", error.message);
            return { players: [], totalCount: 0, error: error.message };
        }

        return {
            players: data || [],
            totalCount: count || 0,
            gamemode: normalizedMode,
            skill: normalizedSkill
        };
    } catch (err) {
        console.error("[SkillsModel.getServerSkillsLeaderboard] Error inesperado:", err.message);
        return { players: [], totalCount: 0, error: err.message };
    }
}

/**
 * Consulta las habilidades almacenadas para un usuario específico.
 */
async function getUserSkills({ osuId, gamemode = "osu" }) {
    try {
        const { getSupabaseClient } = require("../db/database.js");
        const supabase = getSupabaseClient();
        if (!supabase) return null;

        const { data, error } = await supabase
            .from("user_skills")
            .select("*")
            .eq("osu_id", String(osuId))
            .eq("gamemode", gamemode)
            .maybeSingle();

        if (error) throw error;
        return data;
    } catch (err) {
        console.error("[SkillsModel.getUserSkills] Error al consultar usuario:", err.message);
        return null;
    }
}

/**
 * ponytail: Motor analítico de Anti-Skills y Puntos Ciegos.
 * Evalúa la brecha relativa entre la fortaleza pico y las demás dimensiones del jugador,
 * calculando la tasa de choke (push vs FC), límites de tempo/BPM, kryptonitas de mods
 * y el arquetipo de mapa némesis.
 */
async function calculateAntiSkills(topScores, gamemode = "osu", options = {}) {
    const scores = Array.isArray(topScores) ? topScores : [];
    const mode = gamemode || "osu";
    const pushProfile = analyzePlayerPushProfile(scores, mode);

    let breakdown = options.skillsBreakdown;
    if (!breakdown) {
        breakdown = await analyzeSkillsBreakdown(scores, mode, options);
    }

    // ponytail: Para osu! standard calculamos Stamina, Finger Control y Vision Profile (High AR vs Low AR)
    let extraOsuSkills = null;
    let visionProfile = null;

    if (mode === "osu" && scores.length > 0) {
        let speedSum = 0, staminaSum = 0, fingerSum = 0;
        let highArSum = 0, lowArSum = 0;
        let totalW = 0;

        scores.forEach((s, idx) => {
            const w = Math.pow(0.95, idx);
            totalW += w;

            const pp = Number(s.pp || 0);
            const accuracy = Number(s.accuracy != null ? s.accuracy : 0.98);
            const accPct = accuracy <= 1 ? accuracy * 100 : accuracy;

            const modsList = Array.isArray(s.mods)
                ? s.mods.map(m => (typeof m === "string" ? m : m.acronym || "")).filter(Boolean)
                : (typeof s.mods === "string" ? s.mods.match(/.{1,2}/g) || [] : []);
            const upperMods = modsList.map(m => m.toUpperCase());
            const modsSet = new Set(upperMods);

            const isDT = modsSet.has("DT") || modsSet.has("NC");
            const isHT = modsSet.has("HT") || modsSet.has("DC");
            const isHR = modsSet.has("HR");
            const isHD = modsSet.has("HD");
            const isEZ = modsSet.has("EZ");

            const bpm = Number(s.beatmap?.bpm || 180);
            const ar = Number(s.beatmap?.ar || 9.0);
            const od = Number(s.beatmap?.accuracy || 8.0);
            const circles = Number(s.beatmap?.count_circles || 0);
            const sliders = Number(s.beatmap?.count_sliders || 0);
            const stats = s.statistics || {};
            const totalHits = (stats.count_300 || 0) + (stats.count_100 || 0) + (stats.count_50 || 0) + (stats.count_miss || 0);
            const totalObj = Math.max(1, (circles + sliders) > 0 ? (circles + sliders) : totalHits);

            const clockRate = isDT ? 1.5 : (isHT ? 0.75 : 1.0);
            let effBPM = bpm * clockRate;
            const effLen = Math.max(20, Number(s.beatmap?.hit_length || 100)) / clockRate;

            let beats = (effLen / 60) * effBPM;
            let circlesPerBeat = beats > 0 ? (circles / beats) : 1.0;
            if (effBPM < 140 && circlesPerBeat >= 1.45) {
                effBPM *= 2.0;
                beats = (effLen / 60) * effBPM;
                circlesPerBeat = beats > 0 ? (circles / beats) : 1.0;
            }
            const circleRatio = circles / totalObj;

            // Acc PP y Strain PP
            let hitWindow300 = 80 - 6 * od;
            if (isEZ) hitWindow300 = 80 - 6 * (od * 0.5);
            if (isHR) hitWindow300 = 80 - 6 * Math.min(10, od * 1.4);
            if (isDT) hitWindow300 /= 1.5;
            if (isHT) hitWindow300 /= 0.75;
            const effOD = Math.max(0, Math.min(11.1, (80 - hitWindow300) / 6));
            const lengthBonus = Math.min(1.15, Math.pow(totalObj / 1500, 0.3));
            let rawAccPP = Math.pow(1.52163, effOD) * Math.pow(Math.max(0, (accPct - 80) / 20), 2.4) * lengthBonus * 2.2;
            rawAccPP = Math.min(rawAccPP, pp * 0.28);
            const strainPP = Math.max(1, Math.pow(Math.max(0, Math.pow(pp, 1.1) - Math.pow(rawAccPP, 1.1)), 1 / 1.1));

            // Speed: Reconoce tempo de tapping (single-tap/bursts) además de streams puros
            const bpmSpeedScale = Math.max(0, (effBPM - 150) / 100);
            let jumpSuppression = circlesPerBeat < 1.05 ? Math.max(0.45, Math.pow(circlesPerBeat / 1.05, 1.1)) : 1.0;
            let baseSpeedPct = 0.12 + Math.max(0, (effBPM - 150) / 120) * 0.28;
            if (effLen >= 90 && totalObj >= 380 && circlesPerBeat >= 0.95 && !isHR) baseSpeedPct = Math.max(baseSpeedPct, 0.25);
            if (isHR) baseSpeedPct *= 0.85;

            const rhythmDensity = Math.max(0.30, Math.min(1.4, (circlesPerBeat - 0.35) / 0.85 + circleRatio * 0.35));
            let highBpmMultiplier = effBPM > 220 ? (1.0 + Math.pow((effBPM - 220) / 75, 1.2) * 0.70) : 1.0;
            let speedFraction = (baseSpeedPct + (bpmSpeedScale * 0.16 * rhythmDensity * highBpmMultiplier)) * jumpSuppression;

            if (circles < 300 && effLen < 60 && circlesPerBeat < 1.15) {
                speedFraction = isDT ? Math.max(0.18, Math.min(0.28, speedFraction * 0.75)) : Math.min(0.18, speedFraction * 0.65);
            }
            const maxAllowed = Math.min(0.68, 0.40 + Math.max(0, (effBPM - 190) / 180) * 0.31);
            speedFraction = Math.max(0.10, Math.min(maxAllowed, speedFraction));
            const rawSpeedPP = strainPP * speedFraction;
            speedSum += mapToSkillCurve(rawSpeedPP / 2.2) * w;

            // Stamina (Resistencia de tapping en streams continuos y mapas extensos)
            const streamCircleDensity = circles / Math.max(30, effLen);
            const staminaLengthFactor = Math.min(1.5, Math.pow(effLen / 120, 0.45));
            const staminaObjFactor = Math.min(1.4, Math.pow(circles / 700, 0.5));
            const rawStaminaPP = (rawSpeedPP * 0.60 + strainPP * 0.40) * (staminaLengthFactor * 0.5 + staminaObjFactor * 0.5) * Math.min(1.3, streamCircleDensity / 3.0);
            staminaSum += mapToSkillCurve(rawStaminaPP / 2.6) * w;

            // Finger Control (Complejidad de sliders y ritmos sincopados)
            const sliderComplexity = Math.min(1.4, (sliders / Math.max(1, circles * 0.4 + 100)) * 1.2);
            const techFactor = (1.0 - Math.min(0.7, circlesPerBeat / 2.0)) * 0.5 + 0.5;
            const rawFingerControlPP = (strainPP * 0.4 + rawAccPP * 0.6) * sliderComplexity * techFactor * (isHD ? 1.1 : 1.0);
            fingerSum += mapToSkillCurve(rawFingerControlPP / 2.0) * w;

            // Vision Profile (High AR vs Low AR / Densidad)
            let baseAR = isHR ? Math.min(10, ar * 1.4) : (isEZ ? ar * 0.5 : ar);
            const baseMs = baseAR <= 5 ? (1800 - 120 * baseAR) : (1200 - 150 * (baseAR - 5));
            const effMs = baseMs / clockRate;
            const effAR = effMs > 1200 ? ((1800 - effMs) / 120) : (5 + (1200 - effMs) / 150);

            let rawHighArPP = 0;
            if (effAR >= 9.8) {
                rawHighArPP = (strainPP * 0.45 + rawSpeedPP * 0.45) * (1.0 + Math.pow(effAR - 9.8, 1.3) * 0.45);
            } else if (effAR >= 9.3) {
                rawHighArPP = (strainPP * 0.25) * (effAR / 10);
            }
            highArSum += mapToSkillCurve(rawHighArPP / 2.8) * w;

            let rawLowArPP = 0;
            if (effAR <= 8.5 || isEZ) {
                const densityFactor = totalObj / effLen;
                rawLowArPP = (pp * 0.35) * (1.0 + Math.max(0, 8.5 - effAR) * 0.4) * (densityFactor / 4.0) * (isEZ ? 1.5 : 1.0);
            }
            lowArSum += mapToSkillCurve(rawLowArPP / 2.5) * w;
        });

        if (totalW > 0) {
            extraOsuSkills = {
                speed: Number((speedSum / totalW).toFixed(2)),
                stamina: Number((staminaSum / totalW).toFixed(2)),
                fingerControl: Number((fingerSum / totalW).toFixed(2)),
                highAR: Number((highArSum / totalW).toFixed(2)),
                lowAR: Number((lowArSum / totalW).toFixed(2))
            };
        }
    }

    const MODE_SKILLS = {
        osu: ["aim", "speed", "acc", "stamina", "fingerControl"],
        taiko: ["stamina", "acc", "color", "rhythm"],
        fruits: ["movement", "speed", "acc", "precision"],
        catch: ["movement", "speed", "acc", "precision"],
        mania: ["stream", "jack", "acc", "tech"]
    };

    const targetKeys = MODE_SKILLS[mode] || MODE_SKILLS.osu;
    const scoresMap = {};
    let maxSkillVal = 0;
    let strongestKey = targetKeys[0];

    targetKeys.forEach(k => {
        let val = Number((breakdown[k] != null ? breakdown[k] : 0).toFixed(2));
        if (mode === "osu" && extraOsuSkills && extraOsuSkills[k] != null) {
            val = extraOsuSkills[k];
        }
        scoresMap[k] = val;
        if (val > maxSkillVal) {
            maxSkillVal = val;
            strongestKey = k;
        }
    });

    if (maxSkillVal <= 0) {
        maxSkillVal = 10;
    }

    // ponytail: Cálculo de brecha relativa Δ_k y ratio R_k respecto al pico del jugador
    const deficits = targetKeys.map(k => {
        const score = scoresMap[k] || 0;
        const deficit = Number(Math.max(0, maxSkillVal - score).toFixed(2));
        const ratio = Number(((score / maxSkillVal) * 100).toFixed(1));

        let severity = "balanced";
        if (deficit >= 35 || ratio < 55) {
            severity = "critical";
        } else if (deficit >= 20 || ratio < 75) {
            severity = "moderate";
        } else if (deficit >= 10) {
            severity = "mild";
        }

        return {
            key: k,
            score,
            maxScore: maxSkillVal,
            deficit,
            ratio,
            severity
        };
    });

    deficits.sort((a, b) => b.deficit - a.deficit);

    const primaryDeficit = deficits[0] || { key: "speed", score: 0, deficit: 0, ratio: 100, severity: "balanced" };
    const strongestSkill = { key: strongestKey, score: maxSkillVal };

    // Consistencia y Choke Tendency
    const fcStars = pushProfile.fcStars || 5.0;
    const pushStars = pushProfile.pushStars || 5.5;
    const chokeGap = Number(Math.max(0, pushStars - fcStars).toFixed(2));
    const nonFcRate = pushProfile.nonFcRate != null ? pushProfile.nonFcRate : 0.5;
    const isChokePusher = Boolean(pushProfile.isChokePusher);

    let chokeSeverity = "consistent";
    if (chokeGap >= 1.2 || (isChokePusher && nonFcRate >= 0.75)) {
        chokeSeverity = "severe_choke";
    } else if (chokeGap >= 0.6 || nonFcRate >= 0.50) {
        chokeSeverity = "moderate_choke";
    }

    // Límites de Tempo (BPM)
    const weightedAvgBpm = pushProfile.weightedAvgBpm || 180;
    const comfortBpm = pushProfile.comfortBpm || 195;
    const maxBpmWall = Math.round(comfortBpm + 25);

    // ponytail: Ponderación de mods por decaimiento oficial 0.95^i
    let totalModWeight = 0;
    const modWeights = { DT: 0, HR: 0, HD: 0, EZ: 0, FL: 0, NM: 0 };

    scores.forEach((s, idx) => {
        const weight = Math.pow(0.95, idx);
        totalModWeight += weight;

        const modsList = Array.isArray(s.mods)
            ? s.mods.map(m => (typeof m === "string" ? m : m.acronym || "")).filter(Boolean)
            : (typeof s.mods === "string" ? s.mods.match(/.{1,2}/g) || [] : []);
        const upper = modsList.map(m => m.toUpperCase());

        const hasDT = upper.includes("DT") || upper.includes("NC");
        const hasHR = upper.includes("HR");
        const hasHD = upper.includes("HD");
        const hasEZ = upper.includes("EZ");
        const hasFL = upper.includes("FL");

        if (hasDT) modWeights.DT += weight;
        if (hasHR) modWeights.HR += weight;
        if (hasHD) modWeights.HD += weight;
        if (hasEZ) modWeights.EZ += weight;
        if (hasFL) modWeights.FL += weight;
        if (!hasDT && !hasHR && !hasHD && !hasEZ && !hasFL && !upper.includes("HT")) modWeights.NM += weight;
    });

    const modRatios = {};
    if (totalModWeight > 0) {
        Object.keys(modWeights).forEach(m => {
            modRatios[m] = Number((modWeights[m] / totalModWeight).toFixed(3));
        });
    }

    const kryptoniteMods = [];
    const dominantMods = [];

    Object.keys(modRatios).forEach(m => {
        if (modRatios[m] >= 0.25) dominantMods.push(m);
    });

    // ponytail: Diagnóstico de Kryptonita calibrado para mods principales sin forzar EZ a jugadores estándar
    if (mode === "osu") {
        if (scoresMap.speed < 48 && modRatios.DT < 0.05 && comfortBpm < 195) {
            kryptoniteMods.push("DT");
        }
        if (modRatios.HR < 0.03 && (scoresMap.acc < 65 || (modRatios.DT >= 0.35 && scoresMap.aim >= 65))) {
            kryptoniteMods.push("HR");
        }
        if (modRatios.HD < 0.04 && scores.length >= 20) {
            kryptoniteMods.push("HD");
        }
        if (modRatios.DT >= 0.65 && scoresMap.acc < 58 && modRatios.NM < 0.05) {
            kryptoniteMods.push("NM");
        }
    }

    // ponytail: Arquetipo de Mapa Némesis adaptado a las debilidades reales
    let nemesisId = "speed_wall";
    let triggerMods = "+DT";
    let arZone = `High BPM (> ${maxBpmWall} BPM) / Deathstreams`;
    let estimatedDangerSR = Number((pushStars + 0.3).toFixed(2));

    if (mode === "osu") {
        const isSpeedPlayer = comfortBpm >= 235 || (modRatios.DT || 0) >= 0.35 || (scoresMap.speed || 0) >= 65;
        const isHighBpmPlayer = comfortBpm >= 260 || (modRatios.DT || 0) >= 0.40;
        const isChronicChoker = chokeSeverity === "severe_choke" || (chokeGap >= 0.45 && nonFcRate >= 0.70) || (isChokePusher && nonFcRate >= 0.65);

        if (isChronicChoker) {
            nemesisId = "marathon_endurance";
            triggerMods = (modRatios.HD || 0) > 0.3 ? "+HD" : "NM";
            arZone = "Maratón 5+ min / Difficulty Spike al final";
        } else if (isSpeedPlayer && (primaryDeficit.key === "aim" || (scoresMap.aim || 0) < (scoresMap.speed || 0) - 5)) {
            nemesisId = "cross_screen_hell";
            triggerMods = (modRatios.DT || 0) > 0.4 ? "+HDDT" : "+HR";
            arZone = "Cross-screen jumps / Ángulos agudos";
        } else if (primaryDeficit.key === "aim") {
            nemesisId = "cross_screen_hell";
            triggerMods = (modRatios.DT || 0) > 0.4 ? "+HDDT" : "+HR";
            arZone = "Cross-screen jumps / Ángulos agudos";
        } else if (primaryDeficit.key === "stamina" || ((scoresMap.speed || 0) >= 60 && (scoresMap.stamina || 0) < 55) || (isHighBpmPlayer && (scoresMap.stamina || 0) < 65)) {
            nemesisId = "deathstream_endurance";
            triggerMods = (modRatios.DT || 0) > 0.3 ? "+DT" : "NM";
            arZone = "Streams extensos / Deathstreams sostenidos";
        } else if (primaryDeficit.key === "fingerControl" || ((scoresMap.fingerControl || 0) < 60 && (scoresMap.aim || 0) >= 65)) {
            nemesisId = "polyrhythm_maze";
            triggerMods = "+HD";
            arZone = "Finger Control / Sliders complejos y polirritmias";
        } else if (isHighBpmPlayer && (modRatios.HR || 0) < 0.05 && (scoresMap.acc < 75 || kryptoniteMods.includes("HR"))) {
            nemesisId = "strict_metronome";
            triggerMods = "+HR";
            arZone = "OD 10 / Timing quirúrgico y CS pequeño";
        } else if (isHighBpmPlayer && primaryDeficit.key === "speed") {
            nemesisId = "deathstream_endurance";
            triggerMods = "+DT";
            arZone = `Streams sostenidos a >${Math.max(180, comfortBpm - 20)} BPM / Deathstreams`;
        } else if (primaryDeficit.key === "speed" && comfortBpm < 235) {
            nemesisId = "speed_wall";
            triggerMods = "+DT";
            arZone = `High BPM (> ${maxBpmWall} BPM) / Bursts acelerados`;
        } else if (primaryDeficit.key === "acc" || (scoresMap.acc || 0) < 65) {
            nemesisId = "strict_metronome";
            triggerMods = "+HR";
            arZone = "OD 9.8+ / Polirritmias y timing quirúrgico";
        } else {
            nemesisId = "speed_wall";
            triggerMods = "+DT";
            arZone = `High BPM (> ${maxBpmWall} BPM) / Bursts acelerados`;
        }
    } else if (mode === "taiko") {
        if (primaryDeficit.key === "stamina") {
            nemesisId = "taiko_stream_wall";
            triggerMods = "+DT";
            arZone = "Streams continuos > 260 BPM";
        } else if (primaryDeficit.key === "color") {
            nemesisId = "taiko_complex_patterns";
            triggerMods = "NM";
            arZone = "Patrones complejos DdKkDdKk";
        } else {
            nemesisId = "taiko_strict_od";
            triggerMods = "+HR";
            arZone = "OD 9.0+ / Strict Timing";
        }
    } else if (mode === "fruits" || mode === "catch") {
        if (primaryDeficit.key === "precision") {
            nemesisId = "catch_droplets";
            triggerMods = "+HR";
            arZone = "Droplets finos y CS pequeño";
        } else {
            nemesisId = "catch_hyperdash";
            triggerMods = "+DT";
            arZone = "Hyperjumps cruzados de alta velocidad";
        }
    } else if (mode === "mania") {
        if (primaryDeficit.key === "jack") {
            nemesisId = "mania_dense_chordjack";
            triggerMods = "NM";
            arZone = "Chordjacks densos a alto BPM";
        } else if (primaryDeficit.key === "tech") {
            nemesisId = "mania_ln_release";
            triggerMods = "NM";
            arZone = "Long notes complejas e inverse sliders";
        } else {
            nemesisId = "mania_speed_stream";
            triggerMods = "+DT";
            arZone = "Speed streams densos";
        }
    }

    // Perfil de Visión y Lectura (Sub-vista interactiva)
    if (mode === "osu" && extraOsuSkills) {
        const hdRatio = Number((modWeights.HD / Math.max(1, totalModWeight)).toFixed(3));
        const flRatio = Number((modWeights.FL / Math.max(1, totalModWeight)).toFixed(3));
        const hdReadingScore = Math.min(100, Math.round(hdRatio * 115 * 10) / 10);
        const flReadingScore = Math.min(100, Math.round(flRatio * 200 * 10) / 10);

        const vSkills = {
            highAR: extraOsuSkills.highAR,
            lowAR: extraOsuSkills.lowAR,
            hdReading: hdReadingScore,
            flReading: flReadingScore
        };

        const vKeys = ["highAR", "lowAR", "hdReading"];
        if (flReadingScore > 5) vKeys.push("flReading");

        let vMax = 0, vPeak = "highAR";
        vKeys.forEach(k => {
            if (vSkills[k] > vMax) {
                vMax = vSkills[k];
                vPeak = k;
            }
        });
        if (vMax <= 0) vMax = 10;

        const vDeficits = vKeys.map(k => {
            const sc = vSkills[k];
            const def = Number(Math.max(0, vMax - sc).toFixed(2));
            const rat = Number(((sc / vMax) * 100).toFixed(1));
            let sev = "balanced";
            if (def >= 35 || rat < 55) sev = "critical";
            else if (def >= 20 || rat < 75) sev = "moderate";
            else if (def >= 10) sev = "mild";
            return { key: k, score: sc, maxScore: vMax, deficit: def, ratio: rat, severity: sev };
        }).sort((a, b) => b.deficit - a.deficit);

        let bias = "balanced_vision";
        if (extraOsuSkills.highAR >= 70 && extraOsuSkills.lowAR < 15) {
            bias = "high_ar_focus";
        } else if (extraOsuSkills.lowAR >= 35) {
            bias = "low_ar_focus";
        }

        let vNemesis = {
            id: "density_hell",
            name: "Tormenta de Densidad Visual",
            triggerMods: "+EZHD",
            zone: "Low AR (< 8.0) / Overlap Denso"
        };
        if (bias === "low_ar_focus" || vDeficits[0]?.key === "highAR") {
            vNemesis = {
                id: "high_ar_bullet",
                name: "Ráfaga Supersónica (High AR)",
                triggerMods: "+HDDT",
                zone: "AR 10.3+ / Lectura Instantánea (<330ms)"
            };
        }

        visionProfile = {
            skills: vSkills,
            deficits: vDeficits,
            primaryDeficit: vDeficits[0] || { key: "lowAR", score: 0, deficit: 0, ratio: 100, severity: "balanced" },
            peakSkill: { key: vPeak, score: vMax },
            readingBias: bias,
            nemesis: vNemesis
        };
    }

    const recommendations = [];
    if (primaryDeficit.key === "speed") {
        recommendations.push("training_speed_stamina");
    } else if (primaryDeficit.key === "stamina") {
        recommendations.push("training_stamina");
    } else if (primaryDeficit.key === "fingerControl") {
        recommendations.push("training_finger_control");
    } else if (primaryDeficit.key === "acc") {
        recommendations.push("training_acc_finger_control");
    } else if (primaryDeficit.key === "aim") {
        recommendations.push("training_aim_snapping");
    } else if (primaryDeficit.key === "reading") {
        recommendations.push("training_reading_density");
    }

    if (chokeSeverity === "severe_choke") {
        recommendations.push("training_consistency_choke");
    } else if (primaryDeficit.deficit < 15) {
        recommendations.push("training_balanced_push");
    }

    if (kryptoniteMods.length > 0) {
        recommendations.push("training_mod_diversity");
    }

    return {
        mode,
        strongestSkill,
        primaryDeficit,
        deficits,
        skills: scoresMap,
        consistency: {
            fcStars,
            pushStars,
            chokeGap,
            nonFcRate,
            isChokePusher,
            severity: chokeSeverity
        },
        bpmLimits: {
            weightedAvgBpm,
            comfortBpm,
            maxBpmWall
        },
        modAnalysis: {
            kryptoniteMods,
            dominantMods,
            weights: modRatios
        },
        nemesisArchetype: {
            id: nemesisId,
            triggerMods,
            estimatedDangerSR,
            arZone
        },
        visionProfile,
        recommendations: recommendations.slice(0, 3)
    };
}

module.exports = {
    mapToSkillCurve,
    estimateAccPP,
    calculateTaikoSkillsForScore,
    calculateCatchSkillsForScore,
    calculateManiaSkillsForScore,
    analyzeSkills,
    analyzeSkillsBreakdown,
    clearSkillsCache,
    analyzePlayerPushProfile,
    estimateScoreEffectiveStars,
    estimateMapSkills,
    saveUserSkills,
    getCountrySkillsLeaderboard,
    getServerSkillsLeaderboard,
    getUserSkills,
    calculateAntiSkills
};


