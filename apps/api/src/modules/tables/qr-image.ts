import QRCode from 'qrcode';

export const QR_IMAGE_CONTENT_TYPE = 'image/png';

/**
 * Renders the QR code for a URL as a PNG, sized for printing.
 *
 * - Error correction level Q (about 25 % of the symbol may be damaged): table
 *   stickers get scratched and stained.
 * - A quiet zone of 4 modules, as the QR specification requires for reliable scanning.
 * - Black on white only: a decorated code that fails to scan in a dim bar is worse than a plain one.
 *
 * The image CONTAINS THE TOKEN. It is stored in private storage and served only
 * to staff who may manage QR codes.
 */
export function renderQrPng(url: string): Promise<Buffer> {
  return QRCode.toBuffer(url, {
    type: 'png',
    errorCorrectionLevel: 'Q',
    margin: 4,
    width: 1024,
    color: { dark: '#000000', light: '#ffffff' },
  });
}
