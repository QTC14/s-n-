import { Storage } from './storage.js';

const PBKDF2_ITERATIONS = 310000;
const RECOVERY_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function bufToB64(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

function b64ToBuf(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function randomBytes(len) {
  const buf = new Uint8Array(len);
  crypto.getRandomValues(buf);
  return buf;
}

async function deriveKEKFromSecret(secretString, saltBytes) {
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey(
    'raw',
    enc.encode(secretString),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256'
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['wrapKey', 'unwrapKey', 'encrypt', 'decrypt']
  );
}

async function deriveKEKFromPRF(prfBytes, saltBytes) {
  const baseKey = await crypto.subtle.importKey(
    'raw',
    prfBytes,
    'HKDF',
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: saltBytes,
      info: new TextEncoder().encode('sovayno-webauthn-prf-v1')
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['wrapKey', 'unwrapKey']
  );
}

async function wrapDEK(dek, wrappingKey) {
  const iv = randomBytes(12);
  const wrapped = await crypto.subtle.wrapKey(
    'raw',
    dek,
    wrappingKey,
    { name: 'AES-GCM', iv }
  );
  return {
    iv: bufToB64(iv),
    wrapped: bufToB64(wrapped)
  };
}

async function unwrapDEK(wrapObj, unwrappingKey) {
  return crypto.subtle.unwrapKey(
    'raw',
    b64ToBuf(wrapObj.wrapped),
    unwrappingKey,
    { name: 'AES-GCM', iv: b64ToBuf(wrapObj.iv) },
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt']
  );
}

export function generateRecoveryKey() {
  const bytes = randomBytes(24);
  let raw = '';
  for (let i = 0; i < bytes.length; i++) {
    raw += RECOVERY_ALPHABET[bytes[i] % RECOVERY_ALPHABET.length];
  }
  return raw.match(/.{1,4}/g).join('-');
}

export function normalizeRecoveryKey(input) {
  return (input || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export const VaultCrypto = {
  async setupNewVault(password, initialData) {
    const dek = await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      true,
      ['encrypt', 'decrypt']
    );

    const pwSalt = randomBytes(16);
    const pwKEK = await deriveKEKFromSecret(password, pwSalt);
    const pwWrap = await wrapDEK(dek, pwKEK);

    const recoveryKey = generateRecoveryKey();
    const recSalt = randomBytes(16);
    const recKEK = await deriveKEKFromSecret(normalizeRecoveryKey(recoveryKey), recSalt);
    const recWrap = await wrapDEK(dek, recKEK);

    const meta = {
      version: 1,
      createdAt: new Date().toISOString(),
      passwordWrap: {
        salt: bufToB64(pwSalt),
        ...pwWrap
      },
      recoveryWrap: {
        salt: bufToB64(recSalt),
        ...recWrap
      },
      faceId: null
    };

    await Storage.saveMeta(meta);
    await this.encryptAndSaveData(dek, initialData);

    return { dek, meta, recoveryKey };
  },

  async encryptAndSaveData(dek, dataObj) {
    const iv = randomBytes(12);
    const encoded = new TextEncoder().encode(JSON.stringify(dataObj));
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      dek,
      encoded
    );
    await Storage.saveVaultCipher({
      iv: bufToB64(iv),
      ciphertext: bufToB64(ciphertext),
      updatedAt: new Date().toISOString()
    });
  },

  async decryptData(dek) {
    const payload = await Storage.getVaultCipher();
    if (!payload) return null;
    const plainBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: b64ToBuf(payload.iv) },
      dek,
      b64ToBuf(payload.ciphertext)
    );
    return JSON.parse(new TextDecoder().decode(plainBuf));
  },

  async unlockWithPassword(password) {
    const meta = await Storage.getMeta();
    if (!meta?.passwordWrap) throw new Error('Chưa khởi tạo sổ.');
    const salt = b64ToBuf(meta.passwordWrap.salt);
    const kek = await deriveKEKFromSecret(password, salt);
    try {
      const dek = await unwrapDEK(meta.passwordWrap, kek);
      const data = await this.decryptData(dek);
      return { dek, data, meta };
    } catch {
      throw new Error('Mật khẩu không đúng.');
    }
  },

  async unlockWithRecoveryKey(recoveryInput) {
    const meta = await Storage.getMeta();
    if (!meta?.recoveryWrap) throw new Error('Không tìm thấy mã khôi phục.');
    const normalized = normalizeRecoveryKey(recoveryInput);
    if (normalized.length < 16) throw new Error('Mã khôi phục không hợp lệ.');
    const salt = b64ToBuf(meta.recoveryWrap.salt);
    const kek = await deriveKEKFromSecret(normalized, salt);
    try {
      const dek = await unwrapDEK(meta.recoveryWrap, kek);
      const data = await this.decryptData(dek);
      return { dek, data, meta };
    } catch {
      throw new Error('Mã khôi phục không chính xác.');
    }
  },

  async changePassword(currentPassword, newPassword) {
    const { dek, meta } = await this.unlockWithPassword(currentPassword);
    const pwSalt = randomBytes(16);
    const pwKEK = await deriveKEKFromSecret(newPassword, pwSalt);
    const pwWrap = await wrapDEK(dek, pwKEK);
    meta.passwordWrap = {
      salt: bufToB64(pwSalt),
      ...pwWrap
    };
    await Storage.saveMeta(meta);
    return { dek, meta };
  },

  async resetPasswordWithRecovery(recoveryInput, newPassword) {
    const { dek, data, meta } = await this.unlockWithRecoveryKey(recoveryInput);
    const pwSalt = randomBytes(16);
    const pwKEK = await deriveKEKFromSecret(newPassword, pwSalt);
    const pwWrap = await wrapDEK(dek, pwKEK);

    const newRecoveryKey = generateRecoveryKey();
    const recSalt = randomBytes(16);
    const recKEK = await deriveKEKFromSecret(normalizeRecoveryKey(newRecoveryKey), recSalt);
    const recWrap = await wrapDEK(dek, recKEK);

    meta.passwordWrap = {
      salt: bufToB64(pwSalt),
      ...pwWrap
    };
    meta.recoveryWrap = {
      salt: bufToB64(recSalt),
      ...recWrap
    };
    await Storage.saveMeta(meta);
    return { dek, data, meta, newRecoveryKey };
  },

  async regenerateRecoveryKey(password) {
    const { dek, meta } = await this.unlockWithPassword(password);
    const newRecoveryKey = generateRecoveryKey();
    const recSalt = randomBytes(16);
    const recKEK = await deriveKEKFromSecret(normalizeRecoveryKey(newRecoveryKey), recSalt);
    const recWrap = await wrapDEK(dek, recKEK);
    meta.recoveryWrap = {
      salt: bufToB64(recSalt),
      ...recWrap
    };
    await Storage.saveMeta(meta);
    return newRecoveryKey;
  },

  async checkBiometricSupport() {
    if (!window.isSecureContext) {
      return {
        supported: false,
        reason: 'Cần mở qua HTTPS (hoặc localhost) để dùng Face ID / Touch ID.'
      };
    }
    if (typeof PublicKeyCredential === 'undefined' || !navigator.credentials) {
      return {
        supported: false,
        reason: 'Trình duyệt này chưa hỗ trợ WebAuthn / Face ID.'
      };
    }
    try {
      const avail = await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
      if (!avail) {
        return {
          supported: false,
          reason: 'Thiết bị chưa bật Face ID / Touch ID hoặc trình duyệt chưa hỗ trợ.'
        };
      }
      return { supported: true, reason: '' };
    } catch {
      return {
        supported: false,
        reason: 'Không thể kiểm tra cảm biến sinh trắc học trên thiết bị.'
      };
    }
  },

  async enableFaceId(dek) {
    const check = await this.checkBiometricSupport();
    if (!check.supported) throw new Error(check.reason);

    const challenge = randomBytes(32);
    const userId = randomBytes(16);
    const prfSalt = randomBytes(32);

    const publicKey = {
      challenge,
      rp: {
        name: 'Sổ Vay Nợ Cá Nhân',
        ...(window.location.hostname ? { id: window.location.hostname } : {})
      },
      user: {
        id: userId,
        name: 'owner@sovayno.app',
        displayName: 'Chủ Sổ Vay Nợ'
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 }
      ],
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        userVerification: 'required',
        residentKey: 'preferred'
      },
      timeout: 60000,
      extensions: {
        prf: {
          eval: { first: prfSalt }
        }
      }
    };

    let cred;
    try {
      cred = await navigator.credentials.create({ publicKey });
    } catch (err) {
      if (err?.name === 'NotAllowedError') {
        throw new Error('Bạn đã hủy xác thực Face ID.');
      }
      throw new Error('Không thể thiết lập Face ID: ' + (err?.message || 'Lỗi không xác định'));
    }

    if (!cred) throw new Error('Không nhận được phản hồi từ Face ID.');

    const ext = typeof cred.getClientExtensionResults === 'function'
      ? cred.getClientExtensionResults()
      : {};
    const prfResult = ext?.prf?.results?.first;

    const meta = await Storage.getMeta();
    if (prfResult) {
      const kek = await deriveKEKFromPRF(prfResult, prfSalt);
      const wrapObj = await wrapDEK(dek, kek);
      await Storage.deleteDeviceWrapKey();
      meta.faceId = {
        mode: 'prf',
        credentialId: bufToB64(cred.rawId),
        prfSalt: bufToB64(prfSalt),
        ...wrapObj
      };
    } else {
      const deviceWrapKey = await crypto.subtle.generateKey(
        { name: 'AES-GCM', length: 256 },
        false,
        ['wrapKey', 'unwrapKey']
      );
      const wrapObj = await wrapDEK(dek, deviceWrapKey);
      await Storage.saveDeviceWrapKey(deviceWrapKey);
      meta.faceId = {
        mode: 'device-key',
        credentialId: bufToB64(cred.rawId),
        ...wrapObj
      };
    }

    await Storage.saveMeta(meta);
    return meta;
  },

  async disableFaceId() {
    const meta = await Storage.getMeta();
    if (meta) {
      meta.faceId = null;
      await Storage.saveMeta(meta);
    }
    await Storage.deleteDeviceWrapKey();
    return meta;
  },

  async unlockWithFaceId() {
    const meta = await Storage.getMeta();
    if (!meta?.faceId?.credentialId) {
      throw new Error('Face ID chưa được kích hoạt.');
    }
    const check = await this.checkBiometricSupport();
    if (!check.supported) throw new Error(check.reason);

    const challenge = randomBytes(32);
    const allowCredentials = [{
      type: 'public-key',
      id: b64ToBuf(meta.faceId.credentialId)
    }];
    const extensions = meta.faceId.mode === 'prf'
      ? { prf: { eval: { first: b64ToBuf(meta.faceId.prfSalt) } } }
      : undefined;

    let assertion;
    try {
      assertion = await navigator.credentials.get({
        publicKey: {
          challenge,
          allowCredentials,
          userVerification: 'required',
          timeout: 60000,
          ...(window.location.hostname ? { rpId: window.location.hostname } : {}),
          ...(extensions ? { extensions } : {})
        }
      });
    } catch (err) {
      if (err?.name === 'NotAllowedError') {
        throw new Error('Đã hủy mở khóa bằng Face ID.');
      }
      throw new Error('Xác thực Face ID thất bại. Hãy dùng mật khẩu.');
    }

    if (!assertion) throw new Error('Không xác thực được Face ID.');

    let dek;
    if (meta.faceId.mode === 'prf') {
      const ext = typeof assertion.getClientExtensionResults === 'function'
        ? assertion.getClientExtensionResults()
        : {};
      const prfResult = ext?.prf?.results?.first;
      if (!prfResult) {
        throw new Error('Không lấy được khóa Face ID. Vui lòng mở bằng mật khẩu.');
      }
      const kek = await deriveKEKFromPRF(prfResult, b64ToBuf(meta.faceId.prfSalt));
      dek = await unwrapDEK(meta.faceId, kek);
    } else {
      const deviceWrapKey = await Storage.getDeviceWrapKey();
      if (!deviceWrapKey) {
        throw new Error('Khóa thiết bị không tồn tại. Vui lòng mở bằng mật khẩu.');
      }
      dek = await unwrapDEK(meta.faceId, deviceWrapKey);
    }

    const data = await this.decryptData(dek);
    return { dek, data, meta };
  },

  async encryptBackupJSON(dataObj, backupPassword) {
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const kek = await deriveKEKFromSecret(backupPassword, salt);
    const encoded = new TextEncoder().encode(JSON.stringify(dataObj));
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      kek,
      encoded
    );
    return JSON.stringify({
      format: 'sovayno-encrypted-v1',
      exportedAt: new Date().toISOString(),
      salt: bufToB64(salt),
      iv: bufToB64(iv),
      ciphertext: bufToB64(ciphertext)
    }, null, 2);
  },

  async decryptBackupJSON(parsedObj, backupPassword) {
    if (parsedObj?.format !== 'sovayno-encrypted-v1') {
      throw new Error('Định dạng file sao lưu mã hóa không hợp lệ.');
    }
    const kek = await deriveKEKFromSecret(backupPassword, b64ToBuf(parsedObj.salt));
    try {
      const plainBuf = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: b64ToBuf(parsedObj.iv) },
        kek,
        b64ToBuf(parsedObj.ciphertext)
      );
      return JSON.parse(new TextDecoder().decode(plainBuf));
    } catch {
      throw new Error('Mật khẩu giải mã file sao lưu không đúng.');
    }
  }
};
