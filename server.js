const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

// Secrets live in .env (see .env.example). Existing process env vars always take precedence.
for(const envFile of ['.env','.env.development.local']){const full=path.join(__dirname,envFile);if(typeof process.loadEnvFile==='function'&&fs.existsSync(full))process.loadEnvFile(full);}
const rateLimit=require('./lib/rate-limit');
const razorpay=require('./lib/razorpay');
const youpi=require('./lib/youpi');
const payments=require('./lib/payments');
const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;
const DB_FILE = path.join(ROOT, 'data', 'db.json');
const UPLOAD_DIR = path.join(ROOT, 'uploads');
const sessions = new Map();
const collections = ['events','faculty','members','faqs'];
const deletingEvents = new Set();
const pendingRegistrations = new Set();
// Hash of the old shipped default admin password. Kept only as a hash so the password itself never appears in code.
const LEGACY_DEFAULT_HASH='053eb64a659f4bab6e96abcf3726ad56:d982a84cbb8eccd83ee42b84bc81715e61d48674911173c5071792d207e87dc76ee198862398bd4e620fd0083ad8563e2e7c48e7cad31b76f00ecdbe122c332a';
function isLegacyPassword(user){return user.passwordHash===LEGACY_DEFAULT_HASH;}
function defaultAdminActive(db){return !(db.users||[]).length||(db.users||[]).some(isLegacyPassword);}
const UUID_RE=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const inflightRegistrations=new Map();
const completedRegistrations=new Map();
const COMPLETED_TTL_MS=24*60*60*1000;
function requestFingerprint(body){const answers=body.answers&&typeof body.answers==='object'?body.answers:{};const sorted=Object.keys(answers).sort().map(k=>[k,String(answers[k]??'').trim()]);return crypto.createHash('sha256').update(JSON.stringify([String(body.eventId||''),sorted])).digest('hex');}
function rememberCompleted(key,fingerprint,result){const now=Date.now();for(const [k,v] of completedRegistrations)if(now-v.at>COMPLETED_TTL_MS||completedRegistrations.size>5000)completedRegistrations.delete(k);else break;completedRegistrations.set(key,{fingerprint,result,at:now});}
function publicSettingsOf(settings){const out={...settings};delete out.sheetWebhookUrl;delete out.sheetWebhookToken;return out;}
function adminSettingsOf(settings){const out={...settings,sheetWebhookTokenSet:Boolean(settings.sheetWebhookToken)};delete out.sheetWebhookToken;return out;}
function isHttps(req){return String(req.headers['x-forwarded-proto']||'').split(',')[0].trim()==='https'||Boolean(req.socket.encrypted);}
// The Apps Script receiver locks the sheet and skips repeated registration IDs, so retrying is safe.
async function syncSheet(settings,payload){
 const attempts=payload.action==='register'?3:1;
 for(let i=1;;i++){try{return await syncSheetOnce(settings,payload);}catch(err){if(i>=attempts)throw err;await new Promise(r=>setTimeout(r,i*1000));}}
}
async function syncSheetOnce(settings,payload){
 if(!settings.sheetWebhookUrl||!settings.sheetWebhookToken)throw Error('Google Sheets is not configured.');
 const target=new URL(settings.sheetWebhookUrl);
 if(target.protocol!=='https:'||target.hostname!=='script.google.com'||!target.pathname.startsWith('/macros/s/'))throw Error('Invalid Google Apps Script web app URL.');
 target.searchParams.set('token',settings.sheetWebhookToken);
 const probe=await fetch(target,{signal:AbortSignal.timeout(8000)});
 const capability=await probe.json();
 if(!probe.ok||capability.ok!==true||capability.protocol!==2)throw Error('Deploy the current Google Sheets receiver first.');
 const response=await fetch(target,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),signal:AbortSignal.timeout(8000)});
 const result=await response.json();
 if(!response.ok||result.ok!==true||result.protocol!==2)throw Error('Google Sheets did not confirm the operation with the current receiver.');
 return result;
}
fs.mkdirSync(path.dirname(DB_FILE), {recursive:true}); fs.mkdirSync(UPLOAD_DIR, {recursive:true});

function readDB(){return JSON.parse(fs.readFileSync(DB_FILE,'utf8'));}
function writeDB(db){const tmp=DB_FILE+'.tmp';fs.writeFileSync(tmp,JSON.stringify(db,null,2));fs.renameSync(tmp,DB_FILE);}
function hashPassword(password,salt=crypto.randomBytes(16).toString('hex')){const hash=crypto.scryptSync(String(password),salt,64).toString('hex');return `${salt}:${hash}`;}
function verifyPassword(password,stored){try{const [salt,expected]=stored.split(':');const actual=crypto.scryptSync(String(password),salt,64);const target=Buffer.from(expected,'hex');return actual.length===target.length&&crypto.timingSafeEqual(actual,target);}catch{return false;}}
function seed(){const db=readDB(),password=process.env.ADMIN_PASSWORD||'';if(password.length<12||verifyPassword(password,LEGACY_DEFAULT_HASH))return;if(!db.users.length){const email=String(process.env.ADMIN_EMAIL||'').trim().toLowerCase();if(!email)return console.error('ADMIN_EMAIL is not set; no admin account was created.');db.users.push({id:crypto.randomUUID(),email,passwordHash:hashPassword(password)});writeDB(db);return;}let changed=false;for(const user of db.users){if(isLegacyPassword(user)){user.passwordHash=hashPassword(password);changed=true;}}if(changed)writeDB(db);}
seed();
function send(res,status,data,headers={}){const body=typeof data==='string'?data:JSON.stringify(data);res.writeHead(status,{'Content-Type':typeof data==='string'?'text/plain; charset=utf-8':'application/json; charset=utf-8','X-Content-Type-Options':'nosniff','Referrer-Policy':'same-origin',...headers});res.end(body);}
function parseCookies(req){return Object.fromEntries((req.headers.cookie||'').split(';').map(x=>x.trim()).filter(Boolean).map(x=>{const i=x.indexOf('=');return [x.slice(0,i),decodeURIComponent(x.slice(i+1))]}));}
// Sessions are stored (as SHA-256 hashes only) on disk so a server restart does not
// silently log the admin out in the middle of editing.
const SESSION_FILE=path.join(ROOT,'sessions','admin-sessions.json'),SESSION_TTL_MS=8*60*60*1000;
const sessionHash=sid=>crypto.createHash('sha256').update(String(sid)).digest('hex');
function persistSessions(){const now=Date.now();for(const [k,s] of sessions)if(!(s.expiresAt>now))sessions.delete(k);try{fs.mkdirSync(path.dirname(SESSION_FILE),{recursive:true});const tmp=SESSION_FILE+'.tmp';fs.writeFileSync(tmp,JSON.stringify([...sessions.values()]),{mode:0o600});fs.renameSync(tmp,SESSION_FILE);}catch(err){console.error('[sessions] Could not save sessions:',err.message);}}
(function loadSessions(){try{const now=Date.now();for(const s of JSON.parse(fs.readFileSync(SESSION_FILE,'utf8')))if(s&&s.hash&&s.expiresAt>now)sessions.set(s.hash,s);}catch{}})();
function createSession(user){const sid=crypto.randomBytes(32).toString('hex'),hash=sessionHash(sid),now=Date.now();sessions.set(hash,{hash,id:user.id,email:user.email,createdAt:now,expiresAt:now+SESSION_TTL_MS});persistSessions();return sid;}
function destroySession(req){const sid=parseCookies(req).sid;if(sid&&sessions.delete(sessionHash(sid)))persistSessions();}
function getSession(req){const sid=parseCookies(req).sid;if(!sid)return null;const hash=sessionHash(sid),s=sessions.get(hash);if(!s)return null;if(!(s.expiresAt>Date.now())){sessions.delete(hash);persistSessions();return null;}const db=readDB();if(!db.users.some(u=>u.id===s.id)){sessions.delete(hash);persistSessions();return null;}return s;}
function auth(req,res){const s=getSession(req);if(!s){send(res,401,{error:'Please sign in again.'});return null;}return s;}
function readBody(req,limit=8*1024*1024){return new Promise((resolve,reject)=>{let chunks=[],size=0;req.on('data',c=>{size+=c.length;if(size>limit){reject(new Error('Request too large'));req.destroy();}else chunks.push(c)});req.on('end',()=>resolve(Buffer.concat(chunks)));req.on('error',reject);});}
async function jsonBody(req){const b=await readBody(req,2*1024*1024);return b.length?JSON.parse(b.toString('utf8')):{};}
function mime(file){return ({'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'application/javascript; charset=utf-8','.json':'application/json; charset=utf-8','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.gif':'image/gif','.svg':'image/svg+xml','.ico':'image/x-icon'})[path.extname(file).toLowerCase()]||'application/octet-stream';}
function serveFile(res,file){if(!fs.existsSync(file)||!fs.statSync(file).isFile())return send(res,404,'Not found');res.writeHead(200,{'Content-Type':mime(file),'X-Content-Type-Options':'nosniff','Cache-Control':file.includes('/uploads/')?'public, max-age=86400':'no-cache'});fs.createReadStream(file).pipe(res);}
function parseMultipart(buffer,contentType){const match=/boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType||'');if(!match)throw Error('Invalid upload form');const boundary=Buffer.from('--'+(match[1]||match[2]));let pos=0;while((pos=buffer.indexOf(boundary,pos))!==-1){pos+=boundary.length;if(buffer[pos]===45)break;if(buffer[pos]===13)pos+=2;const headerEnd=buffer.indexOf(Buffer.from('\r\n\r\n'),pos);if(headerEnd<0)break;const headers=buffer.slice(pos,headerEnd).toString();const dataStart=headerEnd+4;let end=buffer.indexOf(boundary,dataStart);if(end<0)break;let dataEnd=end;if(buffer[dataEnd-2]===13&&buffer[dataEnd-1]===10)dataEnd-=2;const disposition=/name="([^"]+)"(?:; filename="([^"]*)")?/i.exec(headers);const type=/content-type:\s*([^\r\n]+)/i.exec(headers);if(disposition&&disposition[1]==='image'&&disposition[2])return {filename:disposition[2],type:type?type[1].trim().toLowerCase():'',data:buffer.slice(dataStart,dataEnd)};pos=end;}return null;}
const UPLOAD_NAME_RE=/^[0-9]+-[0-9a-f]+\.(jpg|png|webp|gif)$/;
const IMAGE_OWNERS=[['events','Event','title'],['faculty','Faculty','name'],['members','Member','name']];
function listUploads(db){
 const meta=new Map((db.uploads||[]).map(u=>[u.filename,u]));
 return fs.readdirSync(UPLOAD_DIR).filter(f=>UPLOAD_NAME_RE.test(f)).map(filename=>{
  const url='/uploads/'+filename,info=meta.get(filename)||{},stat=fs.statSync(path.join(UPLOAD_DIR,filename));
  const usedBy=[];for(const [coll,label,titleKey] of IMAGE_OWNERS)for(const item of db[coll]||[])if(item.image===url)usedBy.push({collection:coll,id:item.id,title:`${label}: ${item[titleKey]||'Untitled'}`});
  return {filename,url,originalName:info.originalName||filename,size:info.size||stat.size,uploadedAt:info.uploadedAt||new Date(Number(filename.split('-')[0])||stat.mtimeMs).toISOString(),usedBy};
 }).sort((a,b)=>b.uploadedAt.localeCompare(a.uploadedAt));
}
function cleanName(name){return path.basename(name).replace(/[^a-zA-Z0-9._-]/g,'_');}
const YEARS=['First year','Second year','Third year','Fourth year','Other'];
function normPhone(value){return String(value||'').replace(/\D/g,'').slice(-10);}
function findDuplicate(db,eventId,email,phone,exceptId){const e=String(email||'').toLowerCase(),ph=normPhone(phone);return db.registrations.find(r=>r.id!==exceptId&&r.eventId===eventId&&(String(r.email||'').toLowerCase()===e||(ph&&normPhone(r.phone)===ph)));}
function clientIp(req){if(process.env.TRUST_PROXY!=='false'){const forwarded=String(req.headers['x-forwarded-for']||'').split(',')[0].trim();if(forwarded)return forwarded;}return req.socket.remoteAddress||'unknown';}
function tooMany(res,limit){return send(res,429,{error:`Too many attempts. Please try again in ${Math.ceil(limit.retryAfter/60)} minute(s).`},{'Retry-After':String(limit.retryAfter)});}
function publicBaseUrl(req){if(process.env.PUBLIC_BASE_URL)return process.env.PUBLIC_BASE_URL.replace(/\/+$/,'');const proto=String(req.headers['x-forwarded-proto']||'').split(',')[0].trim()||'http';return `${proto}://${req.headers['x-forwarded-host']||req.headers.host}`;}
function redirect(res,location){res.writeHead(303,{Location:location,'Cache-Control':'no-store','Referrer-Policy':'no-referrer'});res.end();}
// Validates a registration form against the event. Returns {error,status} or {db,event,record}.
function buildRegistration(body,id){
 const eventId=String(body.eventId||'');const answers=body.answers&&typeof body.answers==='object'?body.answers:{};
 if(['name','email','phone','college','year'].some(key=>typeof answers[key]!=='string'))return {status:400,error:'Invalid form information.'};
 const name=answers.name.trim(),email=answers.email.trim(),phone=answers.phone.trim(),college=answers.college.trim();
 if(!eventId||!name||!email||!phone||!college||!YEARS.includes(answers.year))return {status:400,error:'Please complete all required fields, including college and year.'};
 if(name.length>100||email.length>160||phone.length>30||college.length>160)return {status:400,error:'Some fields are too long.'};
 if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return {status:400,error:'Enter a valid email address.'};
 if(normPhone(phone).length<10)return {status:400,error:'Enter a valid 10-digit contact number.'};
 const db=readDB();
 if(defaultAdminActive(db))return {status:503,error:'Registration is unavailable until the organiser configures a strong admin password.'};
 if(!db.settings.sheetWebhookUrl||!db.settings.sheetWebhookToken)return {status:503,error:'Registration is unavailable until the organiser connects Google Sheets.'};
 if(deletingEvents.has(eventId))return {status:409,error:'This event is being removed. Please try again.'};
 const event=db.events.find(x=>x.id===eventId);if(!event)return {status:404,error:'This event is no longer available.'};
 const extraLines=String(event.formFields||'').split('\n').map(x=>x.trim()).filter(Boolean);
 for(let i=0;i<extraLines.length;i++){const value=answers['custom_'+i];if(value!==undefined&&typeof value!=='string')return {status:400,error:'Invalid form answer.'};if(extraLines[i].endsWith('*')&&!String(value??'').trim())return {status:400,error:`Please complete: ${extraLines[i].replace(/\*$/,'').trim()}`};const select=extraLines[i].replace(/\*$/,'').trim().match(/^(.*?)\s*\[select:\s*(.*?)\]$/i);if(select&&value&&!select[2].split(',').map(x=>x.trim()).includes(value))return {status:400,error:'Invalid selection.'};}
 if(findDuplicate(db,eventId,email,phone))return {status:409,error:'You have already registered for this event with this email or phone number.'};
 const paid=event.paymentType==='Paid',amount=paid?Number(event.price):0;
 if(paid&&(!Number.isInteger(amount)||amount<1||amount>100000))return {status:400,error:'The organiser has not set a valid fee for this event yet.'};
 const record={id,eventId,eventTitle:event.title,paymentType:paid?'Paid':'Free',amount,paymentStatus:paid?'Pending':'Not required',answers:Object.fromEntries(['name','email','phone','college','year',...extraLines.map((_,i)=>'custom_'+i)].filter(k=>Object.hasOwn(answers,k)).map(k=>[k,String(answers[k]??'').trim().slice(0,500)])),name,email,phone,college,createdAt:new Date().toISOString(),status:'New'};
 return {db,event,record};
}
// Saves a registration to the website database and Google Sheets. Idempotent by registration ID.
async function commitRegistration(record){
 const db=readDB();const existing=db.registrations.find(r=>r.id===record.id);
 if(existing)return {saved:true,sheetSynced:existing.sheetSynced!==false};
 if(deletingEvents.has(record.eventId)||!db.events.some(e=>e.id===record.eventId))return {saved:false,reason:'This event was removed before the registration completed.'};
 if(findDuplicate(db,record.eventId,record.email,record.phone,record.id))return {saved:false,reason:'You have already registered for this event with this email or phone number.'};
 pendingRegistrations.add(record.id);db.registrations.push(record);writeDB(db);
 let sheetSynced=false;
 try{await syncSheet(db.settings,{action:'register',...record});sheetSynced=true;}catch(err){console.error('Google Sheets sync failed:',err.message);}finally{pendingRegistrations.delete(record.id);}
 const latest=readDB(),saved=latest.registrations.find(r=>r.id===record.id);if(saved){saved.sheetSynced=sheetSynced;writeDB(latest);}
 return {saved:true,sheetSynced};
}
function limited(limit){return {status:429,body:{error:`Too many attempts. Please try again in ${Math.ceil(limit.retryAfter/60)} minute(s).`},headers:{'Retry-After':String(limit.retryAfter)}};}
const DEFAULT_REGISTRATION_MESSAGE='Your event registration has been received.';
// One submission = one idempotency key (also used as the registration ID). Runs at most once per key.
async function processRegistration(req,body,key){
 const current=readDB(),prior=current.registrations.find(r=>r.id===key);
 if(prior)return {status:200,body:{message:current.settings.registrationMessage||DEFAULT_REGISTRATION_MESSAGE,sheetSynced:prior.sheetSynced!==false}};
 const ipLimit=await rateLimit.hit('register-ip',clientIp(req),10,600);if(!ipLimit.allowed)return limited(ipLimit);
 const emailKey=String(body.answers?.email||'').trim().toLowerCase();
 if(emailKey){const emailLimit=await rateLimit.hit('register-email',`${body.eventId}:${emailKey}`,5,600);if(!emailLimit.allowed)return limited(emailLimit);}
 const built=buildRegistration(body,key);if(built.error)return {status:built.status,body:{error:built.error,...(built.status===503||/organiser/i.test(built.error)?{contactOrganiser:true}:{})}};
 const {db,record}=built;
 if(record.paymentType==='Paid'){
  if(!payments.configured())return {status:503,body:{error:'Online payment has not been set up by the organiser yet, so paid registrations cannot be accepted right now.',contactOrganiser:true}};
  try{
   const base=publicBaseUrl(req);
   const checkout=await payments.startCheckout({record,callbackUrl:`${base}/payment/callback`,youpiReturnUrl:`${base}/payment/youpi-return?order=${encodeURIComponent(record.id)}`});
   if(checkout.error)return {status:checkout.status,body:{error:checkout.error,...(checkout.contactOrganiser?{contactOrganiser:true}:{})}};
   if(checkout.alreadyPaid)return {status:200,body:{message:'This payment is already complete. Your registration is confirmed.'}};
   return {status:200,body:{paymentUrl:checkout.paymentUrl,message:`Redirecting to secure ${payments.providerLabel()} payment…`}};
  }catch(err){console.error('[payments] Checkout failed:',err.message);return {status:503,body:{error:'The payment system is temporarily unavailable (the payment database could not be reached). No money has been taken. Please try again in a few minutes.',contactOrganiser:true}};}
 }
 const outcome=await commitRegistration(record);if(!outcome.saved)return {status:409,body:{error:outcome.reason}};
 return {status:200,body:{message:db.settings.registrationMessage||DEFAULT_REGISTRATION_MESSAGE,sheetSynced:outcome.sheetSynced}};
}

const server=http.createServer(async(req,res)=>{
 try{
  const url=new URL(req.url,'http://localhost');const p=decodeURIComponent(url.pathname);
  if(req.method==='GET'&&p==='/api/site'){const db=readDB();const out={settings:publicSettingsOf(db.settings)};collections.forEach(k=>out[k]=db[k]||[]);return send(res,200,out,{'Cache-Control':'no-store'});}
  if(req.method==='POST'&&p==='/api/register'){
   const key=String(req.headers['idempotency-key']||'').toLowerCase();
   if(!UUID_RE.test(key))return send(res,400,{error:'Please refresh the page and submit the form again.'});
   let body;try{body=await jsonBody(req);}catch{return send(res,400,{error:'Invalid form information.'});}
   if(!body||typeof body!=='object'||Array.isArray(body))body={};
   const fingerprint=requestFingerprint(body);
   const replayHeaders={'Idempotent-Replayed':'true','Cache-Control':'no-store'};
   const done=completedRegistrations.get(key);
   if(done){if(done.fingerprint!==fingerprint)return send(res,422,{error:'This submission was already used with different details. Please refresh the page.'});return send(res,done.result.status,done.result.body,replayHeaders);}
   const running=inflightRegistrations.get(key);
   if(running){if(running.fingerprint!==fingerprint)return send(res,409,{error:'Your previous submission is still processing. Please wait.'});const result=await running.promise;return send(res,result.status,result.body,{...result.headers,...replayHeaders});}
   // No await between the checks above and this set, so simultaneous requests with one key share a single run.
   const promise=processRegistration(req,body,key).catch(err=>{console.error('Registration failed:',err.message);return {status:500,body:{error:'Server error. Please try again.'}};});
   inflightRegistrations.set(key,{fingerprint,promise});
   let result;try{result=await promise;}finally{inflightRegistrations.delete(key);}
   if(result.status===200&&!result.body.paymentUrl)rememberCompleted(key,fingerprint,result);
   return send(res,result.status,result.body,{'Cache-Control':'no-store',...result.headers});
  }
  if(req.method==='GET'&&p==='/payment/callback'){
   const limit=await rateLimit.hit('payment-callback',clientIp(req),30,600);if(!limit.allowed)return send(res,429,'Too many requests. Please try again later.');
   const q=url.searchParams,linkId=q.get('razorpay_payment_link_id')||'';
   const valid=razorpay.verifyLinkSignature({linkId,referenceId:q.get('razorpay_payment_link_reference_id'),status:q.get('razorpay_payment_link_status'),paymentId:q.get('razorpay_payment_id'),signature:q.get('razorpay_signature')});
   if(!valid||!payments.configured())return redirect(res,'/events?payment=failed');
   try{
    const result=await payments.confirmPayment({linkId,source:'callback'},commitRegistration);
    const state=result.state==='unknown'?'failed':result.state;
    return redirect(res,result.eventId?`/register/${encodeURIComponent(result.eventId)}?payment=${state}`:`/events?payment=${state}`);
   }catch(err){console.error('[payments] Callback confirmation failed:',err.message);return redirect(res,'/events?payment=pending');}
  }
  if(req.method==='GET'&&p==='/payment/youpi-return'){
   const limit=await rateLimit.hit('payment-callback',clientIp(req),30,600);if(!limit.allowed)return send(res,429,'Too many requests. Please try again later.');
   const orderId=String(url.searchParams.get('order')||'').toLowerCase();
   if(!UUID_RE.test(orderId)||!payments.configured())return redirect(res,'/events?payment=failed');
   try{
    const result=await payments.confirmPayment({orderId,source:'return'},commitRegistration);
    const state=result.state==='unknown'?'failed':result.state;
    return redirect(res,result.eventId?`/register/${encodeURIComponent(result.eventId)}?payment=${state}`:`/events?payment=${state}`);
   }catch(err){console.error('[payments] YouPI return confirmation failed:',err.message);return redirect(res,'/events?payment=pending');}
  }
  if(req.method==='POST'&&p==='/api/payments/youpi-webhook'){
   const raw=await readBody(req,1024*1024);
   if(!youpi.verifyWebhookSignature(raw,req.headers))return send(res,400,{error:'Invalid signature.'});
   let payload;try{payload=JSON.parse(raw.toString('utf8'));}catch{return send(res,400,{error:'Invalid JSON.'});}
   const paymentId=typeof payload?.paymentId==='string'?payload.paymentId:'';
   if(!paymentId)return send(res,200,{ok:true,ignored:true});
   try{const result=await payments.confirmPayment({youpiPaymentId:paymentId,source:`webhook:${String(payload.event||'').slice(0,40)}`},commitRegistration);return send(res,200,{ok:true,state:result.state});}
   catch(err){console.error('[payments] YouPI webhook processing failed:',err.message);return send(res,500,{error:'Processing failed.'});}
  }
  if(req.method==='POST'&&p==='/api/payments/webhook'){
   const raw=await readBody(req,1024*1024);
   if(!razorpay.verifyWebhookSignature(raw,req.headers['x-razorpay-signature']))return send(res,400,{error:'Invalid signature.'});
   let payload;try{payload=JSON.parse(raw.toString('utf8'));}catch{return send(res,400,{error:'Invalid JSON.'});}
   const linkId=payload?.payload?.payment_link?.entity?.id;
   if(payload?.event!=='payment_link.paid'||!linkId)return send(res,200,{ok:true,ignored:true});
   try{const result=await payments.confirmPayment({linkId,source:'webhook'},commitRegistration);return send(res,result.state==='pending'?503:200,{ok:true,state:result.state});}
   catch(err){console.error('[payments] Webhook processing failed:',err.message);return send(res,500,{error:'Processing failed.'});}
  }
  if(req.method==='POST'&&p==='/api/admin/login'){const ipLimit=await rateLimit.hit('admin-login-ip',clientIp(req),10,900);if(!ipLimit.allowed)return tooMany(res,ipLimit);const body=await jsonBody(req)||{};const email=String(body.email||'').toLowerCase().trim();const emailLimit=await rateLimit.hit('admin-login-email',email||'(blank)',5,900);if(!emailLimit.allowed)return tooMany(res,emailLimit);const db=readDB();if(defaultAdminActive(db))return send(res,503,{error:'Admin setup required: configure a strong ADMIN_PASSWORD before signing in.'});const user=db.users.find(u=>u.email===email);if(!user||!verifyPassword(body.password||'',user.passwordHash))return send(res,401,{error:'Invalid email or password.'});await rateLimit.reset('admin-login-email',email);const sid=createSession(user);return send(res,200,{email:user.email},{'Set-Cookie':`sid=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=28800${isHttps(req)?'; Secure':''}`,'Cache-Control':'no-store'});}
  if(p.startsWith('/api/admin/')){const session=auth(req,res);if(!session)return;if(req.method==='POST'&&p==='/api/admin/logout'){destroySession(req);return send(res,200,{ok:true},{'Set-Cookie':'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0'});}
   if(req.method==='GET'&&p==='/api/admin/me')return send(res,200,{email:session.email});
   if(req.method==='GET'&&p==='/api/admin/data'){const db=readDB();const out={settings:adminSettingsOf(db.settings),registrations:db.registrations,users:db.users.map(u=>({email:u.email}))};collections.forEach(k=>out[k]=db[k]||[]);return send(res,200,out,{'Cache-Control':'no-store'});}
   if(req.method==='PUT'&&p==='/api/admin/settings'){const body=await jsonBody(req),db=readDB();const allowed=['festivalName','tagline','description','organizer','year','location','heroLogo','primaryColor','registrationMessage','collegeTitle','collegeIntro','collegeDetails','collegeAddress','collegeWebsite','sheetWebhookUrl'];for(const k of allowed)if(typeof body[k]==='string')db.settings[k]=body[k];if(typeof body.sheetWebhookToken==='string'&&body.sheetWebhookToken.trim())db.settings.sheetWebhookToken=body.sheetWebhookToken.trim();writeDB(db);return send(res,200,{settings:adminSettingsOf(db.settings)});}
   const collItem=p.match(/^\/api\/admin\/collection\/([a-z]+)\/item$/);if(req.method==='PUT'&&collItem){const name=collItem[1];if(!collections.includes(name))return send(res,404,{error:'Unknown collection.'});const body=await jsonBody(req)||{};const incoming=body.item;if(!incoming||typeof incoming!=='object'||Array.isArray(incoming))return send(res,400,{error:'Invalid entry.'});if(JSON.stringify(incoming).length>200000)return send(res,400,{error:'This entry is too large to save.'});const id=typeof incoming.id==='string'&&incoming.id.trim()?incoming.id.trim().slice(0,100):crypto.randomUUID();if(name==='events'&&deletingEvents.has(id))return send(res,409,{error:'This event is being deleted. Please wait.'});const db=readDB();const list=Array.isArray(db[name])?db[name]:[];const idx=list.findIndex(x=>x.id===id);let item={...(idx>=0?list[idx]:{}),...incoming,id};
    if(name==='faculty'){const fields=['id','name','role','event','description','contact','image'];if(fields.some(k=>item[k]!==undefined&&typeof item[k]!=='string')||!String(item.name||'').trim()||fields.some(k=>String(item[k]||'').length>(k==='description'?2000:500)))return send(res,400,{error:'Please enter a valid faculty name and details.'});item=Object.fromEntries(fields.filter(k=>typeof item[k]==='string').map(k=>[k,item[k].trim()]));}
    if(name==='events'){if(!String(item.title||'').trim())return send(res,400,{error:'Please enter the event name.'});const paid=item.paymentType==='Paid',price=paid?Number(item.price):0;if(paid&&(!Number.isInteger(price)||price<1||price>100000))return send(res,400,{error:'Enter a whole-rupee fee between ₹1 and ₹1,00,000.'});item.paymentType=paid?'Paid':'Free';item.price=price;if(typeof item.formFields!=='string')item.formFields='';delete item.paymentUrl;}
    if(idx>=0)list[idx]=item;else list.push(item);db[name]=list;writeDB(db);return send(res,200,{item,items:list});}
   const coll=p.match(/^\/api\/admin\/collection\/([a-z]+)$/);if(req.method==='PUT'&&coll){const name=coll[1];if(!collections.includes(name))return send(res,404,{error:'Unknown collection.'});const body=await jsonBody(req);if(!Array.isArray(body.items))return send(res,400,{error:'Expected an items array.'});if(name==='faculty'){const fields=['id','name','role','event','description','contact','image'];if(body.items.length>100||body.items.some(x=>!x||typeof x!=='object'||Array.isArray(x)||fields.some(k=>x[k]!==undefined&&typeof x[k]!=='string')||!String(x.name||'').trim()||fields.some(k=>String(x[k]||'').length>(k==='description'?2000:500))))return send(res,400,{error:'Please enter a valid faculty name and details.'});}let db=readDB();let items=body.items.map(x=>({...x,id:x.id||crypto.randomUUID()}));if(name==='faculty'){const fields=['id','name','role','event','description','contact','image'];items=items.map(item=>Object.fromEntries(fields.filter(k=>typeof item[k]==='string').map(k=>[k,item[k].trim()])));}if(name==='events'){const removed=db.events.filter(old=>!items.some(item=>item.id===old.id));if(removed.length>1)return send(res,400,{error:'Delete one event at a time.'});if(removed.length){if(defaultAdminActive(db))return send(res,403,{error:'Change the default admin password in Security before deleting events.'});const event=removed[0];if(deletingEvents.has(event.id)||pendingRegistrations.has('event:'+event.id)||db.registrations.some(r=>r.eventId===event.id&&pendingRegistrations.has(r.id)))return send(res,409,{error:'Registration sync is in progress. Please try again.'});deletingEvents.add(event.id);try{if(db.settings.sheetWebhookUrl&&db.settings.sheetWebhookToken)await syncSheet(db.settings,{action:'deleteEvent',eventId:event.id,eventTitle:event.title});else if(db.registrations.some(r=>r.eventId===event.id))return send(res,409,{error:'Connect Google Sheets before deleting an event with registrations.'});db=readDB();db.registrations=db.registrations.filter(r=>r.eventId!==event.id);db.events=items;writeDB(db);}catch(err){return send(res,502,{error:'Google Sheets could not confirm deletion. No local data was deleted.'});}finally{deletingEvents.delete(event.id);}return send(res,200,{items:db.events});}}db[name]=items;writeDB(db);return send(res,200,{items:db[name]});}
   const eventSync=p.match(/^\/api\/admin\/event\/([^/]+)\/sync$/);if(eventSync&&req.method==='POST'){const db=readDB();if(defaultAdminActive(db))return send(res,403,{error:'Change the default admin password first.'});const event=db.events.find(x=>x.id===eventSync[1]);if(!event)return send(res,404,{error:'Event not found.'});if(deletingEvents.has(event.id))return send(res,409,{error:'Event deletion is in progress.'});pendingRegistrations.add('event:'+event.id);try{await syncSheet(db.settings,{action:'upsertEvent',eventId:event.id,eventTitle:event.title});return send(res,200,{ok:true});}catch(err){return send(res,502,{error:'Google Sheets did not confirm the event tab. Check the connection and deployed script.'});}finally{pendingRegistrations.delete('event:'+event.id);}}
   const retry=p.match(/^\/api\/admin\/registration\/([^/]+)\/sync$/);if(retry&&req.method==='POST'){let db=readDB();if(defaultAdminActive(db))return send(res,403,{error:'Change the default admin password first.'});const item=db.registrations.find(r=>r.id===retry[1]);if(!item)return send(res,404,{error:'Registration not found.'});if(deletingEvents.has(item.eventId)||pendingRegistrations.has(item.id))return send(res,409,{error:'Sync is already in progress.'});pendingRegistrations.add(item.id);try{await syncSheet(db.settings,{action:'register',...item});db=readDB();const saved=db.registrations.find(r=>r.id===item.id);if(saved){saved.sheetSynced=true;writeDB(db);}return send(res,200,{ok:true});}catch(err){return send(res,502,{error:'Google Sheets did not confirm sync. Check the connection and deployed script.'});}finally{pendingRegistrations.delete(item.id);}}
   const reg=p.match(/^\/api\/admin\/registration\/([^/]+)$/);if(reg&&req.method==='PUT'){const body=await jsonBody(req),db=readDB(),item=db.registrations.find(x=>x.id===reg[1]);if(!item)return send(res,404,{error:'Registration not found.'});item.status=String(body.status||'New').slice(0,30);writeDB(db);return send(res,200,item);}
   if(reg&&req.method==='DELETE'){let db=readDB();if(defaultAdminActive(db))return send(res,403,{error:'Change the default admin password in Security before deleting registrations.'});const item=db.registrations.find(x=>x.id===reg[1]);if(!item)return send(res,404,{error:'Registration not found.'});if(deletingEvents.has(item.eventId)||pendingRegistrations.has(item.id))return send(res,409,{error:'Sync is in progress. Please try again.'});deletingEvents.add(item.eventId);try{await syncSheet(db.settings,{action:'deleteRegistration',eventId:item.eventId,eventTitle:item.eventTitle,id:item.id});db=readDB();db.registrations=db.registrations.filter(x=>x.id!==item.id);writeDB(db);return send(res,200,{ok:true});}catch(err){return send(res,502,{error:'Google Sheets could not confirm deletion. No local data was deleted.'});}finally{deletingEvents.delete(item.eventId);}}
   if(req.method==='POST'&&p==='/api/admin/upload'){const buffer=await readBody(req,6*1024*1024);const part=parseMultipart(buffer,req.headers['content-type']);if(!part)return send(res,400,{error:'Choose an image file.'});const allowed={'image/jpeg':'.jpg','image/png':'.png','image/webp':'.webp','image/gif':'.gif'};const ext=allowed[part.type];if(!ext)return send(res,400,{error:'Only JPG, PNG, WEBP and GIF images are allowed.'});if(part.data.length>5*1024*1024)return send(res,400,{error:'Image must be under 5 MB.'});const filename=Date.now()+'-'+crypto.randomBytes(5).toString('hex')+ext;fs.writeFileSync(path.join(UPLOAD_DIR,filename),part.data);const originalName=cleanName(part.filename).slice(0,120)||filename;const db=readDB();db.uploads=Array.isArray(db.uploads)?db.uploads:[];db.uploads.push({filename,originalName,size:part.data.length,type:part.type,uploadedAt:new Date().toISOString()});writeDB(db);return send(res,200,{url:'/uploads/'+filename,filename,originalName});}
   if(req.method==='GET'&&p==='/api/admin/uploads')return send(res,200,{files:listUploads(readDB())},{'Cache-Control':'no-store'});
   const uploadItem=p.match(/^\/api\/admin\/uploads\/([^/]+)$/);if(uploadItem&&req.method==='DELETE'){const filename=uploadItem[1];if(!UPLOAD_NAME_RE.test(filename))return send(res,400,{error:'Invalid file name.'});const db=readDB();const file=listUploads(db).find(f=>f.filename===filename);if(!file)return send(res,404,{error:'Image not found.'});if(file.usedBy.length)return send(res,409,{error:'This image is still used by: '+file.usedBy.map(u=>u.title).join(', ')+'. Remove it there first.'});fs.unlinkSync(path.join(UPLOAD_DIR,filename));db.uploads=(db.uploads||[]).filter(u=>u.filename!==filename);writeDB(db);return send(res,200,{ok:true});}
   if(req.method==='PUT'&&p==='/api/admin/order'){const body=await jsonBody(req),db=readDB();for(const key of ['categoryOrder','dayOrder']){if(body[key]===undefined)continue;if(!Array.isArray(body[key])||body[key].length>200||body[key].some(v=>typeof v!=='string'||v.length>100))return send(res,400,{error:'Invalid order list.'});db.settings[key]=[...new Set(body[key].map(v=>v.trim()).filter(Boolean))];}writeDB(db);return send(res,200,{settings:adminSettingsOf(db.settings)});}
   if(req.method==='POST'&&p==='/api/admin/password'){const pwLimit=await rateLimit.hit('admin-password',session.id,5,900);if(!pwLimit.allowed)return tooMany(res,pwLimit);const body=await jsonBody(req),db=readDB(),user=db.users.find(u=>u.id===session.id);if(!body.newPassword||String(body.newPassword).length<10)return send(res,400,{error:'Use at least 10 characters for the new password.'});if(!user||!verifyPassword(body.currentPassword||'',user.passwordHash))return send(res,401,{error:'Current password is incorrect.'});user.passwordHash=hashPassword(body.newPassword);writeDB(db);return send(res,200,{ok:true});}
   return send(res,404,{error:'Admin endpoint not found.'});
  }
  if(req.method==='GET'&&p.startsWith('/uploads/'))return serveFile(res,path.join(UPLOAD_DIR,path.basename(p)));
  if(req.method==='GET'&&p==='/admin')return serveFile(res,path.join(ROOT,'public','admin.html'));
  if(req.method==='GET'&&p==='/members')return serveFile(res,path.join(ROOT,'public','members.html'));
  if(req.method==='GET'&&p==='/events')return serveFile(res,path.join(ROOT,'public','events.html'));
  if(req.method==='GET'&&/^\/register\/[^/]+$/.test(p))return serveFile(res,path.join(ROOT,'public','registration.html'));
  if(req.method==='GET'){let file=path.join(ROOT,'public',p==='/'?'index.html':p.replace(/^\//,''));if(file.startsWith(path.join(ROOT,'public'))&&fs.existsSync(file)&&fs.statSync(file).isFile())return serveFile(res,file);if(path.extname(p))return send(res,404,'Not found');return serveFile(res,path.join(ROOT,'public','index.html'));}
  return send(res,404,{error:'Not found'});
 }catch(err){console.error(err);if(!res.headersSent)send(res,500,{error:err.message==='Request too large'?'Request too large':'Server error'});else res.destroy();}
});
server.listen(PORT,()=>console.log(`Festival website running at http://localhost:${PORT}`));
