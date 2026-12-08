/**
 * The install's address, as the person types it: "10x-wiki.example.workers.dev",
 * "https://wiki.example.com/", or a link copied from the web app. Only the
 * origin is kept. HTTPS only; plain HTTP only to this computer, for a local
 * development server (plugin spec 9).
 */
export type InstallAddress = { ok: true; origin: string } | { ok: false; problem: string };

const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function parseInstall(input: string): InstallAddress {
  const text = input.trim();
  if (text === "") return { ok: false, problem: "Enter your 10x Wiki's address." };
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return { ok: false, problem: "That isn't a web address." };
  }
  if (url.username || url.password) return { ok: false, problem: "Leave the user name and password out of the address." };
  if (url.protocol === "http:" && !LOCAL.has(url.hostname)) return { ok: false, problem: "The address must start with https://." };
  if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, problem: "The address must start with https://." };
  if (!url.hostname.includes(".") && !LOCAL.has(url.hostname)) return { ok: false, problem: "That address is incomplete." };
  return { ok: true, origin: url.origin };
}

/** A device name as the person types it, or a default for this kind of device. Kept short: it is a label. */
export function cleanDeviceName(input: string, fallback: string): string {
  const name = input
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return (name || fallback).slice(0, 60);
}

/** What the install shows for this device under Connected apps. */
export const clientName = (deviceName: string) => `Obsidian on ${deviceName}`;
