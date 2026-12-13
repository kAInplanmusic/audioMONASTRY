import { random } from './random';
import { storageGet, storageSet } from './storage';

/**
 * Kollaboration – VENDOR-/CLOUD-FREI.
 *
 * Frueher synchronisierte dieses Modul eine Multiplayer-Session ueber Firestore.
 * Jetzt laeuft alles ausschliesslich LOKAL im Browser (keine Cloud-Verbindung).
 * Die Export-Oberflaeche (`useCollabSession`, `localUser`, Lock-/Update-Methoden)
 * bleibt erhalten, damit die App kompiliert und die lokale UI unveraendert laeuft.
 */

// Lokale Identitaet (persistiert im Browser)
const getLocalUserId = () => {
  let id = storageGet('audiomonastry_user_id');
  if (!id) {
    id = 'user_' + random().toString(36).substring(2, 11);
    storageSet('audiomonastry_user_id', id);
  }
  return id;
};

const getLocalUserName = () => {
  let name = storageGet('audiomonastry_user_name');
  if (!name) {
    const names = ['Alpha', 'Beta', 'Gamma', 'Delta'];
    name = 'Operator ' + names[Math.floor(random() * names.length)] + ' ' + Math.floor(random()*100);
    storageSet('audiomonastry_user_name', name);
  }
  return name;
};

const getLocalUserColor = () => {
  let color = storageGet('audiomonastry_user_color');
  if (!color) {
    const colors = ['#38bdf8', '#fbbf24', '#e879f9', '#34d399', '#f43f5e', '#a78bfa'];
    color = colors[Math.floor(random() * colors.length)];
    storageSet('audiomonastry_user_color', color);
  }
  return color;
};

export const localUser = {
  id: getLocalUserId(),
  name: getLocalUserName(),
  color: getLocalUserColor()
};

