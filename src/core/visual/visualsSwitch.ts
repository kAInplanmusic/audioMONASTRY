/** Visuals-Schalter im Kopf: ein Eintrag im Studio-Speicher der Session, setzen darf ihn nur der Mixer-Halter. */
export const VISUALS_SWITCH_KEY = 'am.visuals.on';

/** Regie der Visuals an/aus (ohne Eintrag an); ebenfalls nur vom Mixer-Halter. */
export const VISUALS_DIRECTION_KEY = 'am.visuals.direction';

/** Einträge im Studio-Speicher, die der Server nur vom Mixer-Halter annimmt. */
export const MIXER_HOLDER_KEYS: ReadonlySet<string> = new Set([VISUALS_SWITCH_KEY, VISUALS_DIRECTION_KEY]);

/** Gespeicherter Wert (JSON) → an? */
export const visualsSwitchOn = (raw: string | null | undefined): boolean => raw === 'true';
