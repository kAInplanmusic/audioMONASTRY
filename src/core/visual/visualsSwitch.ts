/** Visuals-Schalter im Kopf: ein Eintrag im Studio-Speicher der Session, setzen darf ihn nur der Mixer-Halter. */
export const VISUALS_SWITCH_KEY = 'am.visuals.on';

/** Gespeicherter Wert (JSON) → an? */
export const visualsSwitchOn = (raw: string | null | undefined): boolean => raw === 'true';
