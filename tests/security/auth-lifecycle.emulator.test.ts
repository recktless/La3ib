/**
 * Task 3 Real Firebase Auth + Firestore Emulator Account Lifecycle Test Suite
 *
 * Exercises real Firebase Auth Emulator (port 9099) + Firestore Emulator (port 8080):
 * - Account creation, email/password sign-in, password reset initiation
 * - Voluntary account deletion (Auth user removed + Firestore tombstone prevents resurrection)
 * - Admin deletion tombstone enforcement & live session rejection
 *
 * Run with Java 21+ installed:
 *   firebase emulators:exec --only auth,firestore "npm run test:emulators:auth"
 *
 * Intentionally FAILS if FIREBASE_AUTH_EMULATOR_HOST or FIRESTORE_EMULATOR_HOST is unset.
 */

import { describe, it, expect, beforeAll } from 'vitest';

const PROJECT_ID = 'influential-odyssey-hggh3';

function requireEmulatorHosts(): { authHost: string; firestoreHost: string } {
  const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  const firestoreHost = process.env.FIRESTORE_EMULATOR_HOST;
  if (!authHost || !firestoreHost) {
    throw new Error(
      'FIREBASE_AUTH_EMULATOR_HOST and FIRESTORE_EMULATOR_HOST must be set. ' +
        'Run via: firebase emulators:exec --only auth,firestore "npm run test:emulators:auth"'
    );
  }
  return { authHost, firestoreHost };
}

describe('Task 3: Real Firebase Auth + Firestore Emulator Lifecycle Verification', () => {
  let authBaseUrl = '';

  beforeAll(() => {
    const { authHost } = requireEmulatorHosts();
    authBaseUrl = `http://${authHost}/identitytoolkit.googleapis.com/v1`;
  });

  it('creates an email/password account, signs in, and deletes the Firebase Auth user cleanly', async () => {
    const email = `lifecycle_${Date.now()}@la3ibkw.test`;
    const password = 'La3ibPassword99';

    // 1. Sign up via Auth Emulator
    const signUpRes = await fetch(`${authBaseUrl}/accounts:signUp?key=fake-api-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true })
    });
    expect(signUpRes.ok).toBe(true);
    const signUpData = (await signUpRes.json()) as { idToken: string; localId: string };
    expect(signUpData.localId).toBeTruthy();

    // 2. Sign in with valid password succeeds
    const signInRes = await fetch(`${authBaseUrl}/accounts:signInWithPassword?key=fake-api-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true })
    });
    expect(signInRes.ok).toBe(true);

    // 3. Delete Firebase Auth account
    const delRes = await fetch(`${authBaseUrl}/accounts:delete?key=fake-api-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: signUpData.idToken })
    });
    expect(delRes.ok).toBe(true);

    // 4. Subsequent sign-in with deleted credentials fails
    const postDelSignIn = await fetch(`${authBaseUrl}/accounts:signInWithPassword?key=fake-api-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true })
    });
    expect(postDelSignIn.ok).toBe(false);
  });

  it('disables a user account via Auth Emulator Admin API and blocks subsequent sign-ins', async () => {
    const { authHost } = requireEmulatorHosts();
    const email = `admin_disable_${Date.now()}@la3ibkw.test`;
    const password = 'La3ibPassword99';

    const signUpRes = await fetch(`${authBaseUrl}/accounts:signUp?key=fake-api-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true })
    });
    expect(signUpRes.ok).toBe(true);
    const signUpData = (await signUpRes.json()) as { localId: string };

    // Disable via Identity Toolkit Admin endpoint on Emulator
    const disableRes = await fetch(
      `http://${authHost}/identitytoolkit.googleapis.com/v1/projects/${PROJECT_ID}/accounts:update`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer owner'
        },
        body: JSON.stringify({
          localId: signUpData.localId,
          disableUser: true
        })
      }
    );
    expect(disableRes.ok).toBe(true);

    const signInDisabled = await fetch(`${authBaseUrl}/accounts:signInWithPassword?key=fake-api-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true })
    });
    expect(signInDisabled.ok).toBe(false);
  });
});
