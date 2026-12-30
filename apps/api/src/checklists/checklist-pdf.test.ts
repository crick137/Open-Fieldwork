import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateSync, inflateSync } from 'node:zlib';
import { ChecklistPdfModel, checklistImageSize, formatChecklistDate, renderChecklistPdf } from './checklist-pdf';
import { checklistRenderContextSchema } from './checklist-render-context';
import { progressFor } from './checklist-policy';

function crc32(bytes: Buffer) {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  }
  return (value ^ 0xffffffff) >>> 0;
}
function png(width: number, height: number) {
  const chunk = (name: string, data: Buffer) => {
    const kind = Buffer.from(name),
      result = Buffer.alloc(data.length + 12);
    result.writeUInt32BE(data.length);
    kind.copy(result, 4);
    data.copy(result, 8);
    result.writeUInt32BE(crc32(Buffer.concat([kind, data])), result.length - 4);
    return result;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const row = Buffer.alloc(width * 3 + 1, 92);
  row[0] = 0;
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
function fixture(): ChecklistPdfModel {
  const definition: ChecklistPdfModel['definition'] = {
    sections: [
      {
        id: 'inspection',
        title: 'Service inspection',
        fields: [
          { id: 'name', type: 'SHORT_TEXT', label: 'Client acknowledgement', required: true },
          { id: 'count', type: 'NUMBER', label: 'Issues found', required: true },
          { id: 'safe', type: 'CHECKBOX', label: 'Area made safe', required: true },
          {
            id: 'condition',
            type: 'DROPDOWN',
            label: 'Condition',
            options: ['Good', 'Needs attention'],
            required: false,
          },
          { id: 'date', type: 'DATE', label: 'Inspection date', required: false },
          { id: 'notes', type: 'LONG_TEXT', label: 'Visit findings', required: false },
          { id: 'photo', type: 'IMAGE', label: 'Completed work', required: true },
          { id: 'sign', type: 'SIGNATURE', label: 'Customer signature', required: true },
        ],
      },
    ],
  };
  const answers = {
    name: 'Zoë / कविता / தமிழ்',
    count: 0,
    safe: true,
    condition: 'Good',
    date: '2026-10-15',
    notes: 'Inspection complete.',
    photo: { assetIds: ['photo-a'] },
    sign: { assetId: 'signature-a', signerName: 'Zoë García' },
  };
  return {
    company: {
      name: 'Greenway Services',
      email: 'office@example.test',
      address: '12 Garden Road',
      timeZone: 'Asia/Kolkata',
    },
    title: 'Property service record',
    description: 'A saved record of the completed inspection.',
    revision: 2,
    target: {
      type: 'VISIT',
      label: 'Job #17',
      scheduledAt: new Date('2026-10-15T08:00Z'),
      clientName: 'Zoë García',
      serviceAddress: '26 Park Street, Chennai',
    },
    submission: {
      id: 'submission-a',
      version: 3,
      savedAt: new Date('2026-10-15T09:00Z'),
      savedBy: 'Private staff identity',
    },
    definition,
    answers,
    progress: progressFor(definition, answers),
  };
}

test('checklist PDF renders saved answers and actual image/signature streams', async () => {
  const data = fixture(),
    loaded: string[] = [];
  const output = await renderChecklistPdf(data, async (id) => {
    loaded.push(id);
    return png(40, 20);
  });
  assert.equal(output.subarray(0, 5).toString(), '%PDF-');
  assert.ok(output.toString('latin1').includes('/Subtype /Image'));
  assert.deepEqual(loaded, ['photo-a', 'signature-a']);
  assert.ok(output.subarray(-16).toString().includes('%%EOF'));
});

test('a company logo heads the checklist record; a broken one is left out and the record still renders', async () => {
  const images = (output: Buffer) => (output.toString('latin1').match(/\/Subtype \/Image/g) ?? []).length;
  const plain = await renderChecklistPdf(fixture(), async () => png(40, 20));
  const branded = await renderChecklistPdf(
    { ...fixture(), logo: { bytes: png(120, 40), contentType: 'image/png' } },
    async () => png(40, 20),
  );
  assert.equal(images(branded), images(plain) + 1, 'one more image: the logo');
  const broken = await renderChecklistPdf(
    { ...fixture(), logo: { bytes: Buffer.from('not an image'), contentType: 'image/png' } },
    async () => png(40, 20),
  );
  assert.equal(images(broken), images(plain));
  assert.ok(broken.subarray(-16).toString().includes('%%EOF'));
});

test('long saved text paginates and unsupported glyphs fail explicitly', async () => {
  const data = fixture();
  data.answers.notes = Array.from(
    { length: 120 },
    (_, index) => `Inspection detail ${index + 1}: drainage, planting and safe access were reviewed.`,
  ).join('\n');
  const output = await renderChecklistPdf(data, async () => png(40, 20));
  const count = (output.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length;
  assert.ok(count >= 4 && count <= 8, `Unexpected page count ${count}`);
  data.answers.name = 'Unsupported 😀';
  await assert.rejects(() => renderChecklistPdf(data, async () => png(40, 20)), /supports Latin/);
});

test('image metadata limits reject oversized dimensions before decoding and malformed PNGs fail', async () => {
  const large = png(2, 2);
  large.writeUInt32BE(10001, 16);
  assert.throws(() => checklistImageSize(large), /dimensions/);
  const excessivePixels = png(2, 2);
  excessivePixels.writeUInt32BE(6000, 16);
  excessivePixels.writeUInt32BE(6000, 20);
  assert.throws(() => checklistImageSize(excessivePixels), /dimensions/);
  assert.throws(() => checklistImageSize(Buffer.from('<svg></svg>')), /format/);
  const corrupt = png(2, 2).subarray(0, 24);
  await assert.rejects(() => renderChecklistPdf(fixture(), async () => corrupt));
  await assert.rejects(
    () =>
      renderChecklistPdf(fixture(), async () => {
        throw new Error('SEALED_ASSET_MISSING');
      }),
    /SEALED_ASSET_MISSING/,
  );
});

test('aggregate decoded pixels count repeated rendered images, not only unique stored assets', async () => {
  const data = fixture();
  data.definition.sections[0]!.fields = Array.from({ length: 26 }, (_, index) => ({
    id: `photo-${index}`,
    type: 'IMAGE',
    label: 'Saved photograph',
    required: false,
  }));
  data.answers = Object.fromEntries(
    data.definition.sections[0]!.fields.map((field) => [field.id, { assetIds: ['same-image'] }]),
  );
  data.progress = progressFor(data.definition, data.answers);
  const image = png(1000, 1000);
  let loads = 0;
  await assert.rejects(
    () =>
      renderChecklistPdf(data, async () => {
        loads++;
        return image;
      }),
    /aggregate pixel/,
  );
  assert.equal(loads, 1);
});

test('checklist PDF dates and times follow company formats and keep legacy defaults', async () => {
  const sample = new Date('2026-10-15T03:05:00Z'); // 08:35 in Asia/Kolkata
  const noon = new Date('2026-10-15T06:35:00Z'); // 12:05 in Asia/Kolkata
  const afternoon = new Date('2026-10-15T09:05:00Z'); // 14:35 in Asia/Kolkata
  const midnight = new Date('2026-10-14T18:35:00Z'); // 00:05 in Asia/Kolkata

  const legacyContext = checklistRenderContextSchema.parse({
    company: {
      name: 'Greenway Services',
      email: 'office@example.test',
      phone: null,
      address: '12 Garden Road',
      timeZone: 'Asia/Kolkata',
    },
    target: {
      type: 'VISIT',
      label: 'Job #17',
      scheduledAtISO: sample.toISOString(),
      clientName: 'Zoë García',
      serviceAddress: '26 Park Street, Chennai',
    },
    savedBy: 'Staff Member',
  });
  assert.equal(legacyContext.company.dateFormat, undefined);
  assert.equal(legacyContext.company.timeFormat, undefined);

  const configuredContext = checklistRenderContextSchema.parse({
    ...legacyContext,
    company: { ...legacyContext.company, dateFormat: 'MDY', timeFormat: '12' },
  });
  assert.equal(configuredContext.company.dateFormat, 'MDY');
  assert.equal(configuredContext.company.timeFormat, '12');

  const nullContext = checklistRenderContextSchema.parse({
    ...legacyContext,
    company: { ...legacyContext.company, dateFormat: null, timeFormat: null },
  });
  assert.equal(nullContext.company.dateFormat, null);
  assert.equal(nullContext.company.timeFormat, null);

  for (const dateFormat of ['ISO', '']) {
    assert.equal(
      checklistRenderContextSchema.safeParse({ ...legacyContext, company: { ...legacyContext.company, dateFormat } })
        .success,
      false,
    );
  }
  for (const timeFormat of ['am', '24h', '']) {
    assert.equal(
      checklistRenderContextSchema.safeParse({ ...legacyContext, company: { ...legacyContext.company, timeFormat } })
        .success,
      false,
    );
  }

  // Without a chosen format, output matches the existing en-GB medium date / short time style.
  assert.equal(formatChecklistDate(sample, { timeZone: 'Asia/Kolkata' }), '15 Oct 2026');
  assert.equal(formatChecklistDate(sample, { timeZone: 'Asia/Kolkata' }, true), '15 Oct 2026, 08:35');
  assert.equal(formatChecklistDate(afternoon, { timeZone: 'Asia/Kolkata' }, true), '15 Oct 2026, 14:35');
  assert.equal(
    formatChecklistDate(sample, { timeZone: 'Asia/Kolkata', dateFormat: null, timeFormat: null }, true),
    '15 Oct 2026, 08:35',
  );

  // When only timeFormat is set, date stays en-GB day-first and time obeys the chosen clock.
  assert.match(
    formatChecklistDate(afternoon, { timeZone: 'Asia/Kolkata', dateFormat: null, timeFormat: '12' }, true),
    /^15 Oct 2026, 2:35 pm$/i,
  );
  assert.equal(
    formatChecklistDate(afternoon, { timeZone: 'Asia/Kolkata', dateFormat: null, timeFormat: '24' }, true),
    '15 Oct 2026, 14:35',
  );

  // When only dateFormat is set (timeFormat null or undefined), the clock follows the date format's locale.
  for (const timeFormat of [null, undefined] as const) {
    assert.equal(
      formatChecklistDate(sample, { timeZone: 'Asia/Kolkata', dateFormat: 'DMY', timeFormat }, true),
      '15 Oct 2026, 08:35',
    );
    assert.equal(
      formatChecklistDate(sample, { timeZone: 'Asia/Kolkata', dateFormat: 'DMY_NUMERIC', timeFormat }, true),
      '15/10/2026, 08:35',
    );
    assert.equal(
      formatChecklistDate(sample, { timeZone: 'Asia/Kolkata', dateFormat: 'MDY', timeFormat }, true),
      'Oct 15, 2026, 8:35 AM',
    );
    assert.equal(
      formatChecklistDate(sample, { timeZone: 'Asia/Kolkata', dateFormat: 'MDY_NUMERIC', timeFormat }, true),
      '10/15/2026, 8:35 AM',
    );
    assert.match(
      formatChecklistDate(sample, { timeZone: 'Asia/Kolkata', dateFormat: 'YMD', timeFormat }, true),
      /^2026-10-15, 8:35 a\.m\.$/i,
    );
    assert.match(
      formatChecklistDate(afternoon, { timeZone: 'Asia/Kolkata', dateFormat: 'YMD', timeFormat }, true),
      /^2026-10-15, 2:35 p\.m\.$/i,
    );
  }

  // Full matrix with explicit 12h and 24h clocks overriding locale defaults.
  assert.equal(
    formatChecklistDate(sample, { timeZone: 'Asia/Kolkata', dateFormat: 'MDY', timeFormat: '12' }),
    'Oct 15, 2026',
  );
  assert.equal(
    formatChecklistDate(afternoon, { timeZone: 'Asia/Kolkata', dateFormat: 'MDY', timeFormat: '12' }, true),
    'Oct 15, 2026, 2:35 PM',
  );
  assert.equal(
    formatChecklistDate(afternoon, { timeZone: 'Asia/Kolkata', dateFormat: 'MDY', timeFormat: '24' }, true),
    'Oct 15, 2026, 14:35',
  );
  assert.equal(
    formatChecklistDate(sample, { timeZone: 'Asia/Kolkata', dateFormat: 'MDY_NUMERIC', timeFormat: '12' }, true),
    '10/15/2026, 8:35 AM',
  );
  assert.equal(
    formatChecklistDate(afternoon, { timeZone: 'Asia/Kolkata', dateFormat: 'MDY_NUMERIC', timeFormat: '24' }, true),
    '10/15/2026, 14:35',
  );
  assert.match(
    formatChecklistDate(afternoon, { timeZone: 'Asia/Kolkata', dateFormat: 'DMY', timeFormat: '12' }, true),
    /^15 Oct 2026, 2:35 pm$/i,
  );
  assert.equal(
    formatChecklistDate(sample, { timeZone: 'Asia/Kolkata', dateFormat: 'DMY_NUMERIC', timeFormat: '24' }, true),
    '15/10/2026, 08:35',
  );
  assert.match(
    formatChecklistDate(afternoon, { timeZone: 'Asia/Kolkata', dateFormat: 'DMY_NUMERIC', timeFormat: '12' }, true),
    /^15\/10\/2026, 2:35 pm$/i,
  );
  assert.equal(
    formatChecklistDate(afternoon, { timeZone: 'Asia/Kolkata', dateFormat: 'YMD', timeFormat: '24' }),
    '2026-10-15',
  );
  assert.equal(
    formatChecklistDate(afternoon, { timeZone: 'Asia/Kolkata', dateFormat: 'YMD', timeFormat: '24' }, true),
    '2026-10-15, 14:35',
  );
  assert.match(
    formatChecklistDate(afternoon, { timeZone: 'Asia/Kolkata', dateFormat: 'YMD', timeFormat: '12' }, true),
    /^2026-10-15, 2:35 p\.m\.$/i,
  );

  // Midnight and noon boundaries: 00:05 / 12:05 AM and 12:05 / 12:05 PM.
  assert.equal(
    formatChecklistDate(midnight, { timeZone: 'Asia/Kolkata', dateFormat: 'YMD', timeFormat: '24' }, true),
    '2026-10-15, 00:05',
  );
  assert.equal(
    formatChecklistDate(midnight, { timeZone: 'Asia/Kolkata', dateFormat: 'MDY', timeFormat: '12' }, true),
    'Oct 15, 2026, 12:05 AM',
  );
  assert.equal(
    formatChecklistDate(noon, { timeZone: 'Asia/Kolkata', dateFormat: 'YMD', timeFormat: '24' }, true),
    '2026-10-15, 12:05',
  );
  assert.equal(
    formatChecklistDate(noon, { timeZone: 'Asia/Kolkata', dateFormat: 'MDY', timeFormat: '12' }, true),
    'Oct 15, 2026, 12:05 PM',
  );

  // Unrecognized format strings passed directly on ChecklistPdfModel fall back to en-GB short time safely.
  assert.equal(
    formatChecklistDate(sample, { timeZone: 'Asia/Kolkata', dateFormat: 'UNKNOWN', timeFormat: 'UNKNOWN' }, true),
    '15 Oct 2026, 08:35',
  );

  // Invalid dates still fail explicitly with ChecklistPdfError.
  assert.throws(() => formatChecklistDate(new Date('invalid'), { timeZone: 'Asia/Kolkata' }), /invalid date/);

  // PDF rendering writes the formatted Scheduled and Saved strings into the document.
  const extractPdfText = (pdf: Buffer) => {
    const raw = pdf.toString('latin1');
    const objects = new Map<string, { text: string; start: number }>();
    for (const match of raw.matchAll(/(\d+\s+\d+)\s+obj\b([\s\S]*?)endobj/g))
      objects.set(match[1]!, { text: match[2]!, start: match.index! + match[0].indexOf(match[2]!) });
    const inflateStream = (entry: { text: string; start: number }) => {
      const streamMatch = /stream\r?\n([\s\S]*?)\r?\nendstream/.exec(entry.text);
      if (!streamMatch) return null;
      const bodyStart = entry.start + streamMatch.index + streamMatch[0].indexOf(streamMatch[1]!);
      try {
        return inflateSync(pdf.subarray(bodyStart, bodyStart + streamMatch[1]!.length)).toString('latin1');
      } catch {
        return null;
      }
    };
    const parseToUnicode = (stream: string) => {
      const map = new Map<string, string>();
      const utf16Hex = (hex: string) => {
        const buf = Buffer.from(hex, 'hex');
        let out = '';
        for (let i = 0; i + 2 <= buf.length; i += 2) out += String.fromCharCode(buf.readUInt16BE(i));
        return out;
      };
      for (const block of stream.matchAll(/beginbfchar\s*([\s\S]*?)\s*endbfchar/g)) {
        for (const row of block[1]!.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g))
          map.set(row[1]!.toUpperCase(), utf16Hex(row[2]!));
      }
      for (const block of stream.matchAll(/beginbfrange\s*([\s\S]*?)\s*endbfrange/g)) {
        for (const row of block[1]!.matchAll(
          /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[([^\]]+)\])/g,
        )) {
          const from = parseInt(row[1]!, 16),
            to = parseInt(row[2]!, 16);
          if (row[3]) {
            let code = parseInt(row[3], 16);
            for (let cid = from; cid <= to; cid++, code++)
              map.set(cid.toString(16).toUpperCase().padStart(row[1]!.length, '0'), String.fromCodePoint(code));
          } else {
            const values = [...row[4]!.matchAll(/<([0-9A-Fa-f]+)>/g)];
            for (let cid = from, index = 0; cid <= to && index < values.length; cid++, index++)
              map.set(cid.toString(16).toUpperCase().padStart(row[1]!.length, '0'), utf16Hex(values[index]![1]!));
          }
        }
      }
      return map;
    };
    // Map each font resource name (e.g. /F1) to its own ToUnicode CMap so regular/bold/Indic fonts never collide.
    const fontMaps = new Map<string, Map<string, string>>();
    for (const obj of objects.values()) {
      for (const fontRef of obj.text.matchAll(/\/(F\d+)\s+(\d+\s+\d+)\s+R/g)) {
        const fontObj = objects.get(fontRef[2]!);
        const cmapRef = fontObj && /\/ToUnicode\s+(\d+\s+\d+)\s+R/.exec(fontObj.text);
        const cmapObj = cmapRef && objects.get(cmapRef[1]!);
        const cmapStream = cmapObj && inflateStream(cmapObj);
        if (cmapStream) fontMaps.set(fontRef[1]!, parseToUnicode(cmapStream));
      }
    }
    let activeFont = '';
    let decoded = '';
    for (const obj of objects.values()) {
      for (const ref of obj.text.matchAll(/\/Contents\s+(\d+\s+\d+)\s+R/g)) {
        const contentObj = objects.get(ref[1]!);
        const content = contentObj && inflateStream(contentObj);
        if (!content) continue;
        // Join TJ arrays and Tj strings within each text operator so individual characters stay contiguous.
        for (const token of content.matchAll(/\/(F\d+)\s+[\d.]+\s+Tf|<([0-9A-Fa-f]+)>/g)) {
          if (token[1]) activeFont = token[1];
          else if (token[2]) {
            const map = fontMaps.get(activeFont);
            if (!map) continue;
            const hex = token[2].toUpperCase();
            for (let i = 0; i + 4 <= hex.length; i += 4) decoded += map.get(hex.slice(i, i + 4)) ?? '';
          }
        }
      }
    }
    return decoded;
  };
  const base = {
    ...fixture(),
    target: { ...fixture().target, scheduledAt: sample },
    submission: { ...fixture().submission, savedAt: afternoon },
  };
  const legacyPdf = await renderChecklistPdf(base, async () => png(40, 20));
  const usPdf = await renderChecklistPdf(
    { ...base, company: { ...base.company, dateFormat: 'MDY', timeFormat: '12' } },
    async () => png(40, 20),
  );
  const legacyText = extractPdfText(legacyPdf);
  const usText = extractPdfText(usPdf);
  assert.ok(legacyText.includes('Scheduled 15 Oct 2026'), `legacy PDF missing Scheduled date: ${legacyText}`);
  assert.ok(legacyText.includes('Saved 15 Oct 2026, 14:35'), `legacy PDF missing Saved date/time: ${legacyText}`);
  assert.ok(usText.includes('Scheduled Oct 15, 2026'), `US PDF missing Scheduled date: ${usText}`);
  assert.ok(usText.includes('Saved Oct 15, 2026, 2:35 PM'), `US PDF missing Saved date/time: ${usText}`);
});
