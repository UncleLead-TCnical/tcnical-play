/**
 * Wake-on-LAN magic packet: 6 x 0xFF followed by the target MAC 16 times,
 * sent as a UDP broadcast (default port 9).
 */
import dgram from 'node:dgram';
import { normalizeMac } from '../../../core/net.js';

export function buildMagicPacket(mac) {
  const bytes = Buffer.from(normalizeMac(mac).replace(/:/g, ''), 'hex');
  const packet = Buffer.alloc(6 + 16 * 6, 0xff);
  for (let i = 0; i < 16; i += 1) bytes.copy(packet, 6 + i * 6);
  return packet;
}

/**
 * @param {{mac: string, address?: string, port?: number, repeat?: number}} opts
 */
export function sendMagicPacket({ mac, address = '255.255.255.255', port = 9, repeat = 3 }) {
  const packet = buildMagicPacket(mac);
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', (err) => {
      socket.close();
      reject(err);
    });
    socket.bind(() => {
      socket.setBroadcast(true);
      let sent = 0;
      const sendOne = () => {
        socket.send(packet, 0, packet.length, port, address, (err) => {
          if (err) {
            socket.close();
            reject(err);
            return;
          }
          sent += 1;
          if (sent >= repeat) {
            socket.close();
            resolve({ bytes: packet.length, sent });
          } else {
            setTimeout(sendOne, 100);
          }
        });
      };
      sendOne();
    });
  });
}
