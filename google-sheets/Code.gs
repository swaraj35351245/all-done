function doGet(e) {
  const expected=PropertiesService.getScriptProperties().getProperty('GALAXIA_TOKEN');
  const supplied=e&&e.parameter?e.parameter.token:'';
  return reply(expected&&supplied===expected?{ok:true}:{ok:false,error:'Unauthorized'});
}
function doPost(e) {
  const expected = PropertiesService.getScriptProperties().getProperty('GALAXIA_TOKEN');
  const supplied = e && e.parameter ? e.parameter.token : '';
  if (!expected || supplied !== expected) return reply({ok:false,error:'Unauthorized'});
  const lock = LockService.getScriptLock();
  try {
    // One writer at a time: simultaneous submissions queue here (up to 30s) instead of overwriting each other.
    if (!lock.tryLock(30000)) return reply({ok:false,error:'Sheet is busy, please retry'});
    const payload = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (!payload.eventId || !payload.eventTitle) throw new Error('Missing event identity');
    const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
    const properties = PropertiesService.getScriptProperties();
    const key = 'EVENT_' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(payload.eventId))).slice(0, 24);
    const sheetId = properties.getProperty(key);
    let sheet = sheetId ? spreadsheet.getSheets().find(s => String(s.getSheetId()) === sheetId) : null;
    const action = payload.action || 'register';
    if (action === 'deleteEvent') {
      const legacy = spreadsheet.getSheetByName('Registrations');
      if (legacy && legacy.getLastRow() > 1) {
        const rows = legacy.getRange(2, 3, legacy.getLastRow()-1, 1).getValues();
        if (rows.some(row => String(row[0]) === String(payload.eventTitle))) throw new Error('Legacy registrations require manual review');
      }
      if (sheet) { if (spreadsheet.getSheets().length === 1) spreadsheet.insertSheet('Sheet1'); spreadsheet.deleteSheet(sheet); }
      properties.deleteProperty(key);
      return reply({ok:true});
    }
    if (action === 'deleteRegistration') {
      if (!payload.id) throw new Error('Missing registration ID');
      const legacy = spreadsheet.getSheetByName('Registrations');
      if (legacy && legacy.getLastRow() > 1 && legacy.getRange(2,2,legacy.getLastRow()-1,1).getValues().some(row=>String(row[0])===String(payload.id))) throw new Error('Legacy registration requires manual review');
      if (sheet && sheet.getLastRow() > 1) {
        const ids=sheet.getRange(2,2,sheet.getLastRow()-1,1).getValues();
        for(let i=ids.length-1;i>=0;i--) if(String(ids[i][0])===String(payload.id)) sheet.deleteRow(i+2);
      }
      return reply({ok:true});
    }
    if (action !== 'register' && action !== 'upsertEvent') throw new Error('Unknown action');
    if (!sheet) {
      const suffix = key.slice(-6);
      const base = String(payload.eventTitle).replace(/[\\/?*\[\]:]/g,' ').trim().slice(0,80) || 'Event';
      const title = base + ' - ' + suffix;
      if (spreadsheet.getSheetByName(title)) throw new Error('Event sheet name already exists');
      sheet = spreadsheet.insertSheet(title);
      properties.setProperty(key,String(sheet.getSheetId()));
      sheet.appendRow(['Submitted At','Registration ID','Event','Name','Email','Phone','College','Year','Registration Type','Amount (INR)','Payment Status','Registration Status','All Form Answers']);
      sheet.setFrozenRows(1);
    }
    if (action === 'upsertEvent') {
      const desired=(String(payload.eventTitle).replace(/[\\/?*\[\]:]/g,' ').trim().slice(0,80)||'Event')+' - '+key.slice(-6);
      if(sheet.getName()!==desired){if(spreadsheet.getSheetByName(desired))throw new Error('Event sheet name already exists');sheet.setName(desired);}
      return reply({ok:true});
    }
    if (!payload.id) throw new Error('Missing registration ID');
    if (sheet.getLastRow()>1) {
      // Columns B..F = Registration ID, Event, Name, Email, Phone. Skip a row that repeats the same ID, email or phone.
      const normPhone = value => String(value == null ? '' : value).replace(/\D/g,'').slice(-10);
      const email = String(payload.email||'').trim().toLowerCase(), phone = normPhone(payload.phone);
      const rows = sheet.getRange(2,2,sheet.getLastRow()-1,5).getValues();
      const duplicate = rows.some(row => String(row[0])===String(payload.id) || (email && String(row[3]).replace(/^'/,'').trim().toLowerCase()===email) || (phone && normPhone(row[4])===phone));
      if (duplicate) return reply({ok:true,duplicate:true});
    }
    const safe = value => {const text=String(value == null ? '' : value);return /^[=+\-@\t\r]/.test(text) ? "'"+text : text;};
    const answers=payload.answers||{};
    const values=[safe(payload.createdAt||new Date().toISOString()),safe(payload.id),safe(payload.eventTitle),safe(payload.name),safe(payload.email),safe(payload.phone),safe(payload.college),safe(answers.year),safe(payload.paymentType||'Free'),Number(payload.amount||0),safe(payload.paymentStatus),safe(payload.status||'New'),safe(JSON.stringify(answers))];
    // While holding the lock, claim the next empty row for this submission only, then commit it before releasing.
    const row = sheet.getLastRow() + 1;
    sheet.getRange(row, 1, 1, values.length).setValues([values]);
    SpreadsheetApp.flush();
    return reply({ok:true,row:row});
  } catch (err) { return reply({ok:false,error:String(err.message||err)}); }
  finally { if (lock.hasLock()) lock.releaseLock(); }
}
function reply(value) { value.protocol=2; return ContentService.createTextOutput(JSON.stringify(value)).setMimeType(ContentService.MimeType.JSON); }
