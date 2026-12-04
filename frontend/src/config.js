/**
 * Runtime configuration, read from Vite build-time env vars.
 *
 * VITE_API_URL    – backend API base, e.g. https://inventory-backend.onrender.com/api
 * VITE_SOCKET_URL – Socket.io origin; defaults to the origin of VITE_API_URL
 * VITE_TOMTOM_KEY – optional TomTom browser key (maps/routing). Without it the
 *                   app falls back to OpenStreetMap tiles and skips TomTom calls.
 *
 * In `vite dev` the API defaults to the local backend; in a production build
 * it defaults to same-origin `/api` so a missing variable fails visibly
 * instead of silently calling localhost.
 */
const env = import.meta.env;

const stripTrailingSlash = (url) => url.replace(/\/+$/, '');

export const API_URL = stripTrailingSlash(
  env.VITE_API_URL || (env.DEV ? 'http://localhost:5000/api' : '/api')
);

const originOf = (url) => {
  try {
    return new URL(url, window.location.origin).origin;
  } catch {
    return window.location.origin;
  }
};

export const SOCKET_URL = stripTrailingSlash(env.VITE_SOCKET_URL || originOf(API_URL));

export const TOMTOM_KEY = env.VITE_TOMTOM_KEY || '';
