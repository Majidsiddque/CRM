// Temporary mock for argon2 to bypass Windows native module issues
// This allows the server to start for demonstration purposes
// Authentication will not work properly, but other CRM features will

import crypto from 'node:crypto';

const argon2 = {
  argon2id: 2,
  
  async hash(password, options) {
    void options;
    // Simple hash for demonstration - NOT SECURE, only for getting server running
    const hash = crypto.createHash('sha256').update(password).digest('hex');
    return `$argon2id$v=19$m=19456,t=2,p=1$${hash.substring(0, 22)}$${hash}`;
  },
  
  async verify(hash, password) {
    // Mock verification
    if (!hash || !password) return false;
    try {
      const passwordHash = crypto.createHash('sha256').update(password).digest('hex');
      return hash.includes(passwordHash);
    } catch {
      return false;
    }
  }
};

export default argon2;
