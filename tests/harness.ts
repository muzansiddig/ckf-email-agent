import net from 'node:net';

export interface CapturedSmtpMessage {
  mailFrom: string;
  rcptTo: string[];
  rawData: string;
}

export interface MockSmtpServerHandle {
  port: number;
  messages: CapturedSmtpMessage[];
  attempts: number;
  setBehavior: (opts: {
    failFirstNConnections?: number;
    rejectAuth?: boolean;
    tempFailDataCount?: number;
  }) => void;
  close: () => Promise<void>;
}

/**
 * Lightweight RFC 5321 TCP SMTP test server supporting AUTH PLAIN / AUTH LOGIN,
 * transient 4xx fault injection, socket-drop fault injection, and auth failure simulation.
 */
export async function startMockSmtpServer(validUser: string, validPass: string): Promise<MockSmtpServerHandle> {
  const messages: CapturedSmtpMessage[] = [];
  let attempts = 0;
  let failFirstNConnections = 0;
  let rejectAuth = false;
  let tempFailDataCount = 0;

  const server = net.createServer((socket) => {
    attempts++;
    if (failFirstNConnections > 0) {
      failFirstNConnections--;
      socket.destroy();
      return;
    }

    let buffer = '';
    let inData = false;
    let dataBuffer = '';
    let authStage: 'none' | 'user' | 'pass' = 'none';
    let authedUser = '';
    let currentFrom = '';
    let currentTo: string[] = [];

    const sendLine = (line: string) => {
      if (!socket.destroyed) socket.write(`${line}\r\n`);
    };

    sendLine('220 mock-ckf-smtp.local ESMTP Ready');

    socket.on('data', (chunk) => {
      const str = chunk.toString('utf8');
      if (inData) {
        dataBuffer += str;
        const endIdx = dataBuffer.indexOf('\r\n.\r\n');
        if (endIdx !== -1) {
          const rawData = dataBuffer.slice(0, endIdx);
          inData = false;
          dataBuffer = '';
          if (tempFailDataCount > 0) {
            tempFailDataCount--;
            sendLine('451 4.3.0 Temporary server error, please retry');
          } else {
            messages.push({ mailFrom: currentFrom, rcptTo: [...currentTo], rawData });
            sendLine('250 2.0.0 OK queued as MOCK-QUEUE-ID');
          }
        }
        return;
      }

      buffer += str;
      let idx: number;
      while ((idx = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);

        if (authStage === 'user') {
          authedUser = Buffer.from(line.trim(), 'base64').toString('utf8');
          authStage = 'pass';
          sendLine('334 UGFzc3dvcmQ6');
          continue;
        }
        if (authStage === 'pass') {
          const pass = Buffer.from(line.trim(), 'base64').toString('utf8');
          authStage = 'none';
          if (rejectAuth || authedUser !== validUser || pass !== validPass) {
            sendLine('535 5.7.8 Incorrect authentication data');
          } else {
            sendLine('235 2.7.0 Authentication succeeded');
          }
          continue;
        }

        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          sendLine('250-mock-ckf-smtp.local');
          sendLine('250-AUTH PLAIN LOGIN');
          sendLine('250 OK');
        } else if (upper.startsWith('AUTH PLAIN')) {
          const b64 = line.slice(10).trim();
          const decoded = Buffer.from(b64, 'base64').toString('utf8').split('\0');
          const user = decoded[1] ?? '';
          const pass = decoded[2] ?? '';
          if (rejectAuth || user !== validUser || pass !== validPass) {
            sendLine('535 5.7.8 Incorrect authentication data');
          } else {
            sendLine('235 2.7.0 Authentication succeeded');
          }
        } else if (upper === 'AUTH LOGIN') {
          authStage = 'user';
          sendLine('334 VXNlcm5hbWU6');
        } else if (upper.startsWith('MAIL FROM:')) {
          currentFrom = line.slice(10).trim();
          currentTo = [];
          sendLine('250 2.1.0 OK');
        } else if (upper.startsWith('RCPT TO:')) {
          currentTo.push(line.slice(8).trim());
          sendLine('250 2.1.5 OK');
        } else if (upper === 'DATA') {
          inData = true;
          dataBuffer = '';
          sendLine('354 Start mail input; end with <CRLF>.<CRLF>');
        } else if (upper === 'RSET') {
          currentFrom = '';
          currentTo = [];
          sendLine('250 OK');
        } else if (upper === 'QUIT') {
          sendLine('221 Bye');
          socket.end();
        } else {
          sendLine('250 OK');
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as net.AddressInfo;

  return {
    port: addr.port,
    messages,
    get attempts() {
      return attempts;
    },
    setBehavior(opts) {
      if (opts.failFirstNConnections !== undefined) failFirstNConnections = opts.failFirstNConnections;
      if (opts.rejectAuth !== undefined) rejectAuth = opts.rejectAuth;
      if (opts.tempFailDataCount !== undefined) tempFailDataCount = opts.tempFailDataCount;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

export interface MockImapServerHandle {
  port: number;
  attempts: number;
  setBehavior: (opts: { failFirstNConnections?: number; rejectAuth?: boolean }) => void;
  close: () => Promise<void>;
}

/**
 * Minimal RFC 3501 TCP IMAP test server for testing IMAP auth, socket drops, and reconnection backoff.
 */
export async function startMockImapServer(validUser: string, validPass: string): Promise<MockImapServerHandle> {
  let attempts = 0;
  let failFirstNConnections = 0;
  let rejectAuth = false;

  const server = net.createServer((socket) => {
    attempts++;
    if (failFirstNConnections > 0) {
      failFirstNConnections--;
      socket.destroy();
      return;
    }

    socket.write('* OK [CAPABILITY IMAP4rev1] Mock CKF IMAP Ready\r\n');
    let buffer = '';

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let idx: number;
      while ((idx = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const parts = line.split(' ');
        const tag = parts[0] || 'A1';
        const cmd = (parts[1] || '').toUpperCase();

        if (cmd === 'CAPABILITY') {
          socket.write('* CAPABILITY IMAP4rev1\r\n');
          socket.write(`${tag} OK CAPABILITY completed\r\n`);
        } else if (cmd === 'LOGIN') {
          const rest = line.slice(tag.length + 1 + cmd.length + 1);
          const ok = !rejectAuth && rest.includes(validUser) && rest.includes(validPass);
          if (ok) {
            socket.write(`${tag} OK LOGIN completed\r\n`);
          } else {
            socket.write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
          }
        } else if (cmd === 'AUTHENTICATE') {
          socket.write(`${tag} NO [AUTHENTICATIONFAILED] Unsupported mechanism\r\n`);
        } else if (cmd === 'LIST') {
          socket.write('* LIST (\\HasNoChildren) "." "INBOX"\r\n');
          socket.write('* LIST (\\Sent) "." "INBOX.Sent"\r\n');
          socket.write(`${tag} OK LIST completed\r\n`);
        } else if (cmd === 'STATUS') {
          socket.write('* STATUS "INBOX" (MESSAGES 0 UIDNEXT 1)\r\n');
          socket.write(`${tag} OK STATUS completed\r\n`);
        } else if (cmd === 'LOGOUT') {
          socket.write('* BYE Logging out\r\n');
          socket.write(`${tag} OK LOGOUT completed\r\n`);
          socket.end();
        } else {
          socket.write(`${tag} OK ${cmd} completed\r\n`);
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as net.AddressInfo;

  return {
    port: addr.port,
    get attempts() {
      return attempts;
    },
    setBehavior(opts) {
      if (opts.failFirstNConnections !== undefined) failFirstNConnections = opts.failFirstNConnections;
      if (opts.rejectAuth !== undefined) rejectAuth = opts.rejectAuth;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
