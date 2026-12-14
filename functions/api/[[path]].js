// Capella Pages Functions API. Requires D1 binding DB, ACCESS_TEAM_DOMAIN,
// ACCESS_AUD, and ADMIN_EMAILS (comma-separated). All endpoints require a
// verified Cloudflare Access JWT, including requests to *.pages.dev.
const reply=(v,s=200)=>new Response(JSON.stringify(v),{status:s,headers:{"content-type":"application/json","cache-control":"no-store"}});
const allowedStatuses=["pending","roasted","packed","shipped","picked_up"];
const paymentStatuses=["awaiting_payment","paid","cancelled","refunded"];
function nextFriday(date=new Date()){
 const p=Object.fromEntries(new Intl.DateTimeFormat("en-US",{timeZone:"America/Los_Angeles",year:"numeric",month:"2-digit",day:"2-digit",weekday:"short",hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).formatToParts(date).map(x=>[x.type,x.value]));
 const d=new Date(Date.UTC(+p.year,+p.month-1,+p.day));let n=(5-d.getUTCDay()+7)%7;
 if(n===0&&(+p.hour>=15))n=7;
 d.setUTCDate(d.getUTCDate()+n);return d.toISOString().slice(0,10);
}
// The Friday-Saturday production window rolls forward Sunday at 8:30 AM Pacific.
// Until that time, Saturday and early Sunday still belong to the prior Friday.
function productionFriday(date=new Date()){
 const p=Object.fromEntries(new Intl.DateTimeFormat("en-US",{timeZone:"America/Los_Angeles",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).formatToParts(date).map(x=>[x.type,x.value]));
 const d=new Date(Date.UTC(+p.year,+p.month-1,+p.day));
 const weekday=d.getUTCDay();
 const minutes=(+p.hour)*60+(+p.minute);
 const offset=weekday===5?0:weekday===6?-1:weekday===0&&minutes<510?-2:(5-weekday+7)%7;
 d.setUTCDate(d.getUTCDate()+offset);
 return d.toISOString().slice(0,10);
}
function b64(s){return Uint8Array.from(atob(s.replace(/-/g,"+").replace(/_/g,"/")),c=>c.charCodeAt(0))}
async function verify(request,env){
 const reject=reason=>({ok:false,reason});
 const token=request.headers.get("Cf-Access-Jwt-Assertion");
 if(!token)return reject("missing_access_assertion");
 if(!env.ACCESS_TEAM_DOMAIN||!env.ACCESS_AUD||!env.ADMIN_EMAILS)return reject("missing_server_configuration");
 const chunks=token.split(".");if(chunks.length!==3)return reject("invalid_token_format");
 try{
  const header=JSON.parse(new TextDecoder().decode(b64(chunks[0])));
  const body=JSON.parse(new TextDecoder().decode(b64(chunks[1])));
  const domain=env.ACCESS_TEAM_DOMAIN.replace(/^https?:\/\//,"").replace(/\/$/,"");
  if(header.alg!=="RS256"||!header.kid)return reject("unsupported_token_signature");
  if(body.iss!=="https://"+domain)return reject("issuer_mismatch");
  if(![].concat(body.aud||[]).includes(env.ACCESS_AUD.trim()))return reject("audience_mismatch");
  if(!body.exp||body.exp<=Date.now()/1000||(body.nbf&&body.nbf>Date.now()/1000))return reject("token_expired_or_not_yet_valid");
  if(!env.ADMIN_EMAILS.split(",").map(x=>x.trim().toLowerCase()).includes(String(body.email||"").toLowerCase()))return reject("email_not_authorized");
  const response=await fetch("https://"+domain+"/cdn-cgi/access/certs");
  if(!response.ok)return reject("certificates_unavailable");
  const jwks=await response.json();const jwk=jwks.keys.find(x=>x.kid===header.kid);
  if(!jwk)return reject("signing_key_not_found");
  const key=await crypto.subtle.importKey("jwk",jwk,{name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"},false,["verify"]);
  return (await crypto.subtle.verify("RSASSA-PKCS1-v1_5",key,b64(chunks[2]),new TextEncoder().encode(chunks[0]+"."+chunks[1])))?{ok:true}:reject("invalid_signature");
 }catch(e){console.error("Access verification failed",e);return reject("verification_exception")}
}
const fail=(msg,s=400)=>reply({error:msg},s);
async function ensureRecurring(db){
 const now=productionFriday();const until=new Date(now+"T12:00:00Z");until.setUTCDate(until.getUTCDate()+70);const limit=until.toISOString().slice(0,10);
 const {results:plans}=await db.prepare("SELECT * FROM recurring_custom_orders WHERE active=1 AND start_friday<=?").bind(limit).all();
 for(const p of plans){
  let day=new Date(p.start_friday+"T12:00:00Z");
  for(let i=0;i<12&&day.toISOString().slice(0,10)<=limit;i++){
   const friday=day.toISOString().slice(0,10);
   if(friday>=now){
    const id="rec_"+p.id+"_"+friday;
    const existing=await db.prepare("SELECT id FROM orders WHERE id=?").bind(id).first();
    if(!existing){
     await db.batch([
      db.prepare("INSERT OR IGNORE INTO orders(id,source,customer_name,customer_email,status,delivery_method,notes,roast_window_date,amount_total_cents) VALUES (?,?,?,?,?,?,?,?,?)").bind(id,"manual",p.customer_name,p.customer_email,"awaiting_payment",p.delivery_method,"Recurring custom order · "+p.payment_method+(p.notes?" · "+p.notes:""),friday,p.quantity*p.unit_price_cents),
      db.prepare("INSERT INTO order_items(order_id,bag_size_oz,quantity,unit_price_cents) VALUES (?,?,?,?)").bind(id,p.bag_size_oz,p.quantity,p.unit_price_cents)
     ]);
    }
   }
   day.setUTCDate(day.getUTCDate()+(p.interval_weeks*7));
  }
 }
}


// Upcoming Stripe subscription renewals. Subscription orders are only written to D1 when Stripe
// charges the renewal (invoice.paid in the checkout Worker), so future deliveries are projected
// here from Stripe. Needs a STRIPE_SECRET_KEY secret on this Pages project (a restricted key
// with read access to Subscriptions and Customers is enough).
const SUB_PRICE_OZ={price_1Ub9RvDaBLaitTQvbwSj5Jrg:8,price_1Ub9RuDaBLaitTQvtirxmCMZ:8,price_1Ub9RuDaBLaitTQvKOmTfxKZ:8,price_1Ub9RvDaBLaitTQvKAOJKqjd:16,price_1Ub9RuDaBLaitTQvxveuHpu2:16,price_1Ub9RvDaBLaitTQv3KPPCcmm:16};
const CHURCH_PRICE="price_1UbT8XDaBLaitTQvJebMg5wr";
async function scheduledSubscriptions(env,db,window){
 if(!env.STRIPE_SECRET_KEY)return {scheduled:[],paused:[],note:"Add a STRIPE_SECRET_KEY secret to show upcoming subscription renewals."};
 const subs=[];let after="";
 for(let page=0;page<5;page++){
  const res=await fetch("https://api.stripe.com/v1/subscriptions?status=active&limit=100&expand[]=data.customer"+(after?"&starting_after="+after:""),{headers:{Authorization:"Bearer "+env.STRIPE_SECRET_KEY}});
  const data=await res.json();if(!res.ok)throw Error("Stripe: "+(data.error?.message||res.status));
  subs.push(...data.data);if(!data.has_more||!data.data.length)break;after=data.data.at(-1).id;
 }
 const horizon=new Date(window+"T12:00:00Z");horizon.setUTCDate(horizon.getUTCDate()+42);const until=horizon.toISOString().slice(0,10);
 const {results:existing}=await db.prepare("SELECT stripe_subscription_id,roast_window_date FROM orders WHERE stripe_subscription_id IS NOT NULL AND roast_window_date>?").bind(window).all();
 const have=new Set(existing.map(o=>o.stripe_subscription_id+"|"+o.roast_window_date));
 const scheduled=[],paused=[];
 for(const sub of subs){
  const items=sub.items?.data||[];let one=0,half=0;
  for(const it of items){const id=it.price?.id;if(id===CHURCH_PRICE)one+=3*(it.quantity||1);else if(SUB_PRICE_OZ[id]===16)one+=it.quantity||1;else if(SUB_PRICE_OZ[id]===8)half+=it.quantity||1}
  if(!one&&!half)continue;
  const coffee=items.find(it=>it.price?.recurring)||items[0];const rec=coffee?.price?.recurring||{interval:"week",interval_count:1};
  const c=typeof sub.customer==="object"?sub.customer:{};
  const resumes=sub.pause_collection?.resumes_at||0;
  if(sub.pause_collection)paused.push({customer_name:c.name,customer_email:c.email,resumes_on:resumes?new Date(resumes*1000).toLocaleDateString("en-US",{timeZone:"America/Los_Angeles",month:"short",day:"numeric"}):"further notice"});
  let t=sub.current_period_end||coffee?.current_period_end;if(!t)continue;
  for(let i=0;i<12;i++){
   const friday=nextFriday(new Date(t*1000));
   if(friday>until)break;
   const skipped=sub.pause_collection&&(!resumes||t<resumes);
   if(!skipped&&friday>window&&!have.has(sub.id+"|"+friday)){
    scheduled.push({id:"sched_"+sub.id+"_"+friday,scheduled:true,stripe_subscription_id:sub.id,source:"stripe",status:"scheduled",fulfillment_status:"pending",customer_name:c.name||null,customer_email:c.email||null,customer_phone:sub.metadata?.contact_phone||c.phone||null,delivery_method:items.some(it=>it.price?.id===CHURCH_PRICE)?"pickup":(sub.metadata?.delivery||"pickup"),special_request:"Roast: "+(sub.metadata?.roast_preference||"Light")+(sub.metadata?.special_request?" · "+sub.metadata.special_request:""),roast_window_date:friday,one_pound_bags:one,half_pound_bags:half});
   }
   const d=new Date(t*1000);
   if(rec.interval==="month")d.setUTCMonth(d.getUTCMonth()+(rec.interval_count||1));else d.setUTCDate(d.getUTCDate()+(rec.interval==="day"?1:7)*(rec.interval_count||1));
   t=Math.floor(d.getTime()/1000);
  }
 }
 return {scheduled,paused,note:""};
}
// Test email preview uses the same HTML markup as the checkout Worker template.
function escapeHtml(value){return String(value??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));}
async function sendTestEmail(env,recipient){
 if(!env.RESEND_API_KEY)return fail("Add RESEND_API_KEY to capella-admin Pages secrets first",503);
 const order=await env.DB.prepare("SELECT * FROM orders WHERE source='stripe' AND status='paid' ORDER BY created_at DESC LIMIT 1").first();
 if(!order)return fail("No paid Stripe order available for email preview",404);
 const {results:items}=await env.DB.prepare("SELECT bag_size_oz,quantity,unit_price_cents FROM order_items WHERE order_id=?").bind(order.id).all();
 if(!items.length)return fail("Sample order has no items",422);
 const pickup=order.delivery_method==="pickup";
 const greeting=order.customer_name?"Hi "+escapeHtml(order.customer_name.split(" ")[0])+",":"Hello,";
 const fulfillment=pickup?"We'll email you when your coffee is ready for pickup in Yakima.":"We'll email you when your coffee has shipped.";
 const orderRows=items.map(i=>'<tr><td style="padding:12px 0;font:16px Georgia,serif;color:#382318">'+escapeHtml(i.quantity+' × Ethiopia Yirgacheffe · '+(i.bag_size_oz===16?'1 lb':'½ lb'))+'</td></tr>').join('');
 const html=`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;background:#f5f1ec;padding:20px 8px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:580px;background:#fffdfb;border-radius:16px"><tr><td align="center" style="padding:32px 28px 12px"><img src="https://copacapella.com/assets/capella-email-logo.png" alt="Capella Coffee Roasters" width="220" style="display:block;max-width:85%;height:auto;color:#b76b50;font:26px Georgia,serif"><div style="border-bottom:1px solid #d9a28f;margin-top:25px"></div></td></tr><tr><td style="padding:18px 32px 28px;font-family:Georgia,serif;color:#382318"><h1 style="text-align:center;font-size:30px;font-weight:normal;line-height:1.2">Your coffee order is confirmed!</h1><p style="font-size:16px;line-height:1.6">${greeting}</p><p style="font-size:16px;line-height:1.6">Thanks for ordering Capella Coffee. We're excited to roast something good for you.</p><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f7f2ed;border-radius:12px"><tr><td style="padding:20px 22px"><h2 style="font-size:22px;font-weight:normal;margin:0 0 12px">Your order</h2><table role="presentation" width="100%">${orderRows}<tr><td style="border-top:1px solid #ddc9bd;padding-top:12px"><strong>Amount paid: ${order.amount_total_cents==null?'':('$'+(order.amount_total_cents/100).toFixed(2))}</strong></td></tr></table><p style="font-size:15px"><strong>Delivery:</strong> ${pickup?'Free Yakima pickup':'USPS Priority Mail'}</p></td></tr></table><h2 style="font-size:22px;font-weight:normal;margin:26px 0 8px">Our roasting schedule</h2><p style="font-size:16px;line-height:1.6">We roast fresh coffee in small batches each Friday and Saturday. Orders placed before Friday at 10:00 AM Pacific are scheduled for that week's roasting window. Orders placed at or after the cutoff are scheduled for the following week.</p><p style="font-size:16px;line-height:1.6">${fulfillment}</p><p style="font-size:16px;line-height:1.6">Thanks for supporting our little Yakima roastery!</p><p style="text-align:center;font-size:16px;font-style:italic;margin-top:28px">Questions? Just reply to this email.</p><p style="text-align:center;font:13px Arial,sans-serif;color:#8b6c5c;line-height:1.7">Capella Coffee · Freshly roasted. Yakima born.<br><a href="mailto:hello@copacapella.com" style="color:#aa6049">hello@copacapella.com</a></p></td></tr><tr><td><img src="https://copacapella.com/assets/coffee-cherries-email.png" alt="Coffee cherries" width="580" style="display:block;width:100%;height:auto;opacity:.35;filter:grayscale(1)"></td></tr></table></td></tr></table></body></html>`;
 const response=await fetch("https://api.resend.com/emails",{method:"POST",headers:{"Authorization":"Bearer "+env.RESEND_API_KEY,"Content-Type":"application/json"},body:JSON.stringify({from:"Capella Coffee <orders@copacapella.com>",to:[recipient],reply_to:"hello@copacapella.com",subject:"[TEST] Your Capella Coffee order is confirmed!",html})});
 const result=await response.json().catch(()=>({}));
 if(!response.ok){console.error("Capella test email failed",response.status,result.message);return fail("Test email send failed ("+response.status+")",502)}
 return reply({ok:true,message:"Test email sent to "+recipient});
}

async function plaidCall(env,endpoint,data){
 if(!env.PLAID_CLIENT_ID||!env.PLAID_SECRET)throw Error("Plaid production credentials are not configured.");
 const res=await fetch("https://production.plaid.com/"+endpoint,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({client_id:env.PLAID_CLIENT_ID,secret:env.PLAID_SECRET,...data})});
 const result=await res.json();
 if(!res.ok)throw Error("Plaid: "+String(result.error_code||"REQUEST_FAILED"));
 return result;
}
async function bankKey(env){
 const bytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode("capella-bank-token-v1:"+env.PLAID_SECRET));
 return crypto.subtle.importKey("raw",bytes,"AES-GCM",false,["encrypt","decrypt"]);
}
async function sealBank(env,token){
 const iv=crypto.getRandomValues(new Uint8Array(12));
 const ciphertext=await crypto.subtle.encrypt({name:"AES-GCM",iv},await bankKey(env),new TextEncoder().encode(token));
 return JSON.stringify([Array.from(iv),Array.from(new Uint8Array(ciphertext))]);
}
async function openBank(env,stored){
 const [iv,ct]=JSON.parse(stored);
 return new TextDecoder().decode(await crypto.subtle.decrypt({name:"AES-GCM",iv:new Uint8Array(iv)},await bankKey(env),new Uint8Array(ct)));
}
async function bankRoute(request,env,path){
 const db=env.DB;
 if(request.method==="POST"&&request.headers.get("Origin")!==new URL(request.url).origin)return fail("Invalid origin",403);
 if(!env.PLAID_CLIENT_ID||!env.PLAID_SECRET)return fail("Plaid credentials not configured",503);
 await db.prepare("CREATE TABLE IF NOT EXISTS plaid_bank (id INTEGER PRIMARY KEY CHECK(id=1), token TEXT NOT NULL, account_id TEXT NOT NULL, label TEXT NOT NULL)").run();
 const linked=await db.prepare("SELECT * FROM plaid_bank WHERE id=1").first();
 if(request.method==="GET"&&path==="bank/status")return reply({connected:!!linked,label:linked?.label||null});
 if(request.method==="POST"&&path==="bank/link"){
  if(linked)return fail("A bank is already connected",409);
  const result=await plaidCall(env,"link/token/create",{user:{client_user_id:"capella-business"},client_name:"Capella Coffee",products:["transactions"],country_codes:["US"],language:"en",transactions:{days_requested:180}});
  return reply({link_token:result.link_token});
 }
 if(request.method==="POST"&&path==="bank/exchange"){
  if(linked)return fail("A bank is already connected",409);
  const x=await request.json();
  if(typeof x.public_token!=="string"||typeof x.account_id!=="string")return fail("Select one business checking account.");
  const result=await plaidCall(env,"item/public_token/exchange",{public_token:x.public_token});
  try{
   const accounts=await plaidCall(env,"accounts/get",{access_token:result.access_token});
   const account=accounts.accounts.find(a=>a.account_id===x.account_id&&a.type==="depository"&&a.subtype==="checking");
   if(!account)throw Error("Select a checking account.");
   await db.prepare("INSERT INTO plaid_bank(id,token,account_id,label) VALUES(1,?,?,?)").bind(await sealBank(env,result.access_token),account.account_id,account.name+" ••••"+(account.mask||"")).run();
   return reply({connected:true});
  }catch(e){try{await plaidCall(env,"item/remove",{access_token:result.access_token})}catch{}throw e}
 }
 if(request.method==="POST"&&path==="bank/disconnect"){
  if(linked){await plaidCall(env,"item/remove",{access_token:await openBank(env,linked.token)});await db.prepare("DELETE FROM plaid_bank WHERE id=1").run()}
  return reply({connected:false});
 }
 if(request.method==="GET"&&path==="bank/transactions"){
  if(!linked)return fail("Connect your business bank first",409);
  const month=new URL(request.url).searchParams.get("month");
  if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month||""))return fail("Invalid month");
  const start=month+"-01",end=new Date(Date.UTC(+month.slice(0,4),+month.slice(5),0)).toISOString().slice(0,10);
  const today=new Date().toISOString().slice(0,10);
  if(start>today)return reply({transactions:[],label:linked.label});
  const token=await openBank(env,linked.token);
  let transactions=[],offset=0,total=0;
  do{
   const result=await plaidCall(env,"transactions/get",{access_token:token,start_date:start,end_date:end>today?today:end,options:{account_ids:[linked.account_id],count:100,offset}});
   total=result.total_transactions;offset+=result.transactions.length;
   transactions.push(...result.transactions.map(t=>({id:t.transaction_id,date:t.date,name:t.merchant_name||t.name,amount_cents:Math.round(t.amount*100),pending:t.pending,category:t.personal_finance_category?.primary||"UNCLASSIFIED"})));
   if(!result.transactions.length)break;
  }while(offset<total&&offset<2000);
  return reply({transactions,label:linked.label,truncated:offset<total});
 }
 return fail("Not found",404);
}

async function handle(request,env,path){
 if(path.startsWith("bank/")){try{return await bankRoute(request,env,path)}catch(e){const message=String(e.message||"");return fail(message.startsWith("Plaid:")?message:"Bank request failed. Check configuration or try again.",422)}}
 const db=env.DB;if(!db)return fail("Database binding DB is missing",503);
 if(request.method==="POST"&&path==="test-email"){
  const x=await request.json().catch(()=>({}));
  const recipient=String(x.email||"").trim().toLowerCase();
  const allowed=env.ADMIN_EMAILS?.split(",").map(x=>x.trim().toLowerCase())||[];
  if(!allowed.includes(recipient))return fail("Test emails may only be sent to authorized admins",403);
  return sendTestEmail(env,recipient);
 }

 if(request.method==="GET"&&path==="monthly-report"){
  const month=new URL(request.url).searchParams.get("month")||new Intl.DateTimeFormat("en-CA",{timeZone:"America/Los_Angeles",year:"numeric",month:"2-digit"}).format(new Date()).slice(0,7);
  if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))return fail("Invalid month");
  const months=[month,new Date(Date.UTC(+month.slice(0,4),+month.slice(5)-2,1)).toISOString().slice(0,7)];
  const reports=[];
  for(const m of months){
   const from=m+"-01",to=new Date(Date.UTC(+m.slice(0,4),+m.slice(5),1)).toISOString().slice(0,10);
   const sales=await db.prepare(`SELECT COUNT(DISTINCT o.id) AS orders,COALESCE(SUM(o.amount_total_cents),0) AS gross_cents,COALESCE(SUM(CASE WHEN o.stripe_subscription_id IS NOT NULL OR o.id LIKE 'rec_%' OR o.id LIKE 'invoice_%' THEN 1 ELSE 0 END),0) AS recurring_orders FROM orders o WHERE o.status='paid' AND substr(o.created_at,1,10)>=? AND substr(o.created_at,1,10)<?`).bind(from,to).first();
   const bags=await db.prepare(`SELECT COALESCE(SUM(CASE WHEN i.bag_size_oz=16 THEN i.quantity ELSE 0 END),0) AS one_lb,COALESCE(SUM(CASE WHEN i.bag_size_oz=8 THEN i.quantity ELSE 0 END),0) AS half_lb FROM order_items i JOIN orders o ON o.id=i.order_id WHERE o.status='paid' AND substr(o.created_at,1,10)>=? AND substr(o.created_at,1,10)<?`).bind(from,to).first();
   let expenses=[],expensesTotal=0,needsSetup=false;
   try{const result=await db.prepare("SELECT category,COALESCE(SUM(amount_cents),0) AS total_cents FROM finance_expenses WHERE expense_date>=? AND expense_date<? GROUP BY category ORDER BY total_cents DESC").bind(from,to).all();expenses=result.results;expensesTotal=expenses.reduce((sum,e)=>sum+e.total_cents,0)}
   catch(e){if(String(e).includes("no such table"))needsSetup=true;else throw e}
   reports.push({month:m,orders:sales.orders,gross_cents:sales.gross_cents,recurring_orders:sales.recurring_orders,one_lb:bags.one_lb,half_lb:bags.half_lb,expenses,expense_total_cents:expensesTotal,unadjusted_margin_cents:sales.gross_cents-expensesTotal,needsSetup});
  }
  return reply({current:reports[0],previous:reports[1],note:"Gross paid orders may include shipping and taxes. Expenses are manually recorded; processing fees and inventory costs may be missing. This is not accounting profit."});
 }
 if(request.method==="GET"&&path==="finances"){
  const month=new URL(request.url).searchParams.get("month")||new Intl.DateTimeFormat("en-CA",{timeZone:"America/Los_Angeles",year:"numeric",month:"2-digit"}).format(new Date()).slice(0,7);
  if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))return fail("Invalid month");
  const from=month+"-01",to=new Date(Date.UTC(+month.slice(0,4),+month.slice(5),1)).toISOString().slice(0,10);
  const revenue=await db.prepare("SELECT COUNT(*) AS order_count,COALESCE(SUM(amount_total_cents),0) AS gross_cents FROM orders WHERE status='paid' AND substr(created_at,1,10)>=? AND substr(created_at,1,10)<?").bind(from,to).first();
  let expenses=[],expenseTotal=0,needsSetup=false;
  try{
   const x=await db.prepare("SELECT * FROM finance_expenses WHERE expense_date>=? AND expense_date<? ORDER BY expense_date DESC,created_at DESC LIMIT 500").bind(from,to).all();
   expenses=x.results;expenseTotal=expenses.reduce((n,e)=>n+e.amount_cents,0);
  }catch(e){if(String(e).includes("no such table"))needsSetup=true;else throw e}
  return reply({month,needsSetup,revenue:{gross_cents:revenue.gross_cents,order_count:revenue.order_count},expenses,expense_total_cents:expenseTotal,unadjusted_margin_cents:revenue.gross_cents-expenseTotal,notes:"Gross paid order amounts may include shipping and sales tax. Stripe fees and inventory costs are included only if entered as expenses. This is not accounting net income or a tax calculation."});
 }
 if(request.method==="POST"&&path==="finances/expenses"){
  const x=await request.json().catch(()=>({})),amount=Number(x.amount_cents);
  const categories=["green_beans","packaging","shipping","processing_fees","equipment","supplies","marketing","other"];
  if(!/^\d{4}-\d{2}-\d{2}$/.test(x.expense_date||"")||!categories.includes(x.category)||!Number.isSafeInteger(amount)||amount<=0||amount>100000000)return fail("Invalid expense");
  const id=crypto.randomUUID();
  try{await db.prepare("INSERT INTO finance_expenses(id,expense_date,category,vendor,description,amount_cents) VALUES (?,?,?,?,?,?)").bind(id,x.expense_date,x.category,String(x.vendor||"").slice(0,150),String(x.description||"").slice(0,500),amount).run()}
  catch(e){if(String(e).includes("no such table"))return fail("Run database/finance-migration.sql in D1 first",503);throw e}
  return reply({id},201);
 }
 if(request.method==="GET"&&path==="dashboard"){
  await ensureRecurring(db);
  const window=new URL(request.url).searchParams.get("window")||productionFriday();
  if(!/^\d{4}-\d{2}-\d{2}$/.test(window))return fail("Invalid date");
  const {results:orders}=await db.prepare(`SELECT o.*,COALESCE(SUM(CASE WHEN i.bag_size_oz=16 THEN i.quantity ELSE 0 END),0) AS one_pound_bags,COALESCE(SUM(CASE WHEN i.bag_size_oz=8 THEN i.quantity ELSE 0 END),0) AS half_pound_bags FROM orders o LEFT JOIN order_items i ON i.order_id=o.id WHERE (o.roast_window_date=? OR (o.roast_window_date<? AND o.fulfillment_status NOT IN ('shipped','picked_up') AND o.status NOT IN ('cancelled','refunded'))) GROUP BY o.id ORDER BY o.roast_window_date ASC,o.created_at DESC`).bind(window,window).all();
  const {results:completed}=await db.prepare(`SELECT o.*,COALESCE(SUM(CASE WHEN i.bag_size_oz=16 THEN i.quantity ELSE 0 END),0) AS one_pound_bags,COALESCE(SUM(CASE WHEN i.bag_size_oz=8 THEN i.quantity ELSE 0 END),0) AS half_pound_bags FROM orders o LEFT JOIN order_items i ON i.order_id=o.id WHERE o.fulfillment_status IN ('shipped','picked_up') AND o.status NOT IN ('cancelled','refunded') GROUP BY o.id ORDER BY o.updated_at DESC LIMIT 100`).all();
  const {results:shipping}=await db.prepare(`SELECT o.*,COALESCE(SUM(CASE WHEN i.bag_size_oz=16 THEN i.quantity ELSE 0 END),0) AS one_pound_bags,COALESCE(SUM(CASE WHEN i.bag_size_oz=8 THEN i.quantity ELSE 0 END),0) AS half_pound_bags FROM orders o LEFT JOIN order_items i ON i.order_id=o.id WHERE o.delivery_method='shipping' AND o.fulfillment_status!='shipped' AND o.status NOT IN ('cancelled','refunded') GROUP BY o.id ORDER BY o.roast_window_date ASC,o.created_at ASC LIMIT 200`).all();
  const {results:upcoming}=await db.prepare(`SELECT o.*,COALESCE(SUM(CASE WHEN i.bag_size_oz=16 THEN i.quantity ELSE 0 END),0) AS one_pound_bags,COALESCE(SUM(CASE WHEN i.bag_size_oz=8 THEN i.quantity ELSE 0 END),0) AS half_pound_bags FROM orders o LEFT JOIN order_items i ON i.order_id=o.id WHERE o.roast_window_date>? AND o.fulfillment_status NOT IN ('shipped','picked_up') AND o.status NOT IN ('cancelled','refunded') GROUP BY o.id ORDER BY o.roast_window_date ASC,o.created_at ASC LIMIT 200`).bind(window).all();
  const currentOrders=orders.filter(o=>o.roast_window_date===window&&o.fulfillment_status!=="shipped"&&o.fulfillment_status!=="picked_up"&&o.status!=="cancelled"&&o.status!=="refunded");
  const outstanding=orders.filter(o=>o.roast_window_date<window);
  const pending=currentOrders.filter(o=>o.roast_window_date===window&&o.fulfillment_status!=="shipped"&&o.fulfillment_status!=="picked_up"&&o.status!=="cancelled"&&o.status!=="refunded"&&(o.status==="paid"||o.source==="manual"));
  const one=pending.reduce((n,o)=>n+o.one_pound_bags,0),half=pending.reduce((n,o)=>n+o.half_pound_bags,0);
  let subs={scheduled:[],paused:[],note:""};
  try{subs=await scheduledSubscriptions(env,db,window)}catch(e){console.error("Subscription schedule failed",e);subs.note="Couldn't load upcoming subscription renewals from Stripe."}
  const upcomingAll=[...upcoming,...subs.scheduled].sort((a,b)=>a.roast_window_date<b.roast_window_date?-1:a.roast_window_date>b.roast_window_date?1:0);
  return reply({window,summary:{one_pound_bags:one,half_pound_bags:half,total_bags:one+half,total_roasted_pounds:one+half/2},orders:currentOrders,outstanding,upcoming:upcomingAll,completed,shipping,plans:[],paused:subs.paused,subscriptionsNote:subs.note});
 }
 if(request.method==="POST"&&path==="orders"){
  const x=await request.json();
  const quantity=Number(x.quantity),oz=Number(x.bag_size_oz),price=Number(x.unit_price_cents);
  if(!x.customer_name||!["shipping","pickup"].includes(x.delivery_method)||![8,16].includes(oz)||!Number.isInteger(quantity)||quantity<1||quantity>1000||!Number.isInteger(price)||price<0||!paymentStatuses.includes(x.payment_status))return fail("Invalid order");
  const friday=x.roast_window_date||nextFriday();
  if(!/^\d{4}-\d{2}-\d{2}$/.test(friday))return fail("Invalid roast date");
  const id="manual_"+crypto.randomUUID();
  await db.batch([
   db.prepare("INSERT INTO orders(id,source,customer_name,customer_email,status,delivery_method,special_request,notes,roast_window_date,amount_total_cents) VALUES (?,?,?,?,?,?,?,?,?,?)").bind(id,"manual",String(x.customer_name).slice(0,150),String(x.customer_email||"").slice(0,254),x.payment_status,x.delivery_method,String(x.special_request||"").slice(0,500),String(x.notes||"").slice(0,500),friday,price*quantity),
   db.prepare("INSERT INTO order_items(order_id,bag_size_oz,quantity,unit_price_cents) VALUES (?,?,?,?)").bind(id,oz,quantity,price)
  ]);
  return reply({id},201);
 }
 if(request.method==="POST"&&path==="recurring"){
  const x=await request.json();const quantity=Number(x.quantity),oz=Number(x.bag_size_oz),price=Number(x.unit_price_cents),weeks=Number(x.interval_weeks);
  if(!x.customer_name||!["shipping","pickup"].includes(x.delivery_method)||![8,16].includes(oz)||![1,2,4].includes(weeks)||!Number.isInteger(quantity)||quantity<1||quantity>1000||!Number.isInteger(price)||price<0||!["venmo","cash","check","stripe","other"].includes(x.payment_method)||!["paid","awaiting_payment"].includes(x.payment_status)||!/^\d{4}-\d{2}-\d{2}$/.test(x.start_friday))return fail("Invalid recurring order");
  if(new Date(x.start_friday+"T12:00:00Z").getUTCDay()!==5)return fail("Start date must be a Friday");
  const id=crypto.randomUUID();
  await db.prepare("INSERT INTO recurring_custom_orders(id,customer_name,customer_email,bag_size_oz,quantity,interval_weeks,start_friday,delivery_method,payment_method,payment_status,unit_price_cents,notes) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)").bind(id,String(x.customer_name).slice(0,150),String(x.customer_email||"").slice(0,254),oz,quantity,weeks,x.start_friday,x.delivery_method,x.payment_method,x.payment_status,price,String(x.notes||"").slice(0,500)).run();
  return reply({id},201);
 }
 if(request.method==="PATCH"&&path.startsWith("orders/")){
  const id=decodeURIComponent(path.slice(7));const x=await request.json();
  if(x.tracking_number!==undefined){
   const tracking=String(x.tracking_number||"").trim();
   if(!/^[A-Za-z0-9 -]{0,40}$/.test(tracking))return fail("Invalid tracking number");
   const existing=await db.prepare("SELECT delivery_method,notes FROM orders WHERE id=?").bind(id).first();
   if(!existing||existing.delivery_method!=="shipping")return fail("Shipping order not found",404);
   const clean=String(existing.notes||"").replace(/(?:^|\n)USPS tracking: [^\n]*/g,"").trim();
   const notes=[clean,tracking?"USPS tracking: "+tracking:""].filter(Boolean).join("\n");
   await db.prepare("UPDATE orders SET notes=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(notes,id).run();
  }
  if(x.fulfillment_status!==undefined){
   if(!allowedStatuses.includes(x.fulfillment_status))return fail("Invalid fulfillment status");
   await db.prepare("UPDATE orders SET fulfillment_status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(x.fulfillment_status,id).run();
  }
  if(x.payment_status!==undefined){
   if(!paymentStatuses.includes(x.payment_status))return fail("Invalid payment status");
   const o=await db.prepare("SELECT source FROM orders WHERE id=?").bind(id).first();
   if(!o||o.source!=="manual")return fail("Only manual orders can have payment status edited");
   await db.prepare("UPDATE orders SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(x.payment_status,id).run();
  }
  return reply({ok:true});
 }
 if(request.method==="PATCH"&&path.startsWith("recurring/")){
  const id=decodeURIComponent(path.slice(10)),x=await request.json();
  if(typeof x.active!=="boolean")return fail("Invalid status");
  const plan=await db.prepare("SELECT id,active FROM recurring_custom_orders WHERE id=?").bind(id).first();
  if(!plan)return fail("Recurring order not found",404);
  if(!x.active){
   const now=productionFriday();
   await db.batch([
    db.prepare("UPDATE recurring_custom_orders SET active=0 WHERE id=?").bind(id),
    db.prepare("UPDATE orders SET status='cancelled',updated_at=CURRENT_TIMESTAMP WHERE id LIKE ? AND roast_window_date>=? AND status='awaiting_payment' AND fulfillment_status NOT IN ('shipped','picked_up') AND source='manual'").bind("rec_"+id+"_%",now)
   ]);
  }else{
   await db.prepare("UPDATE recurring_custom_orders SET active=1 WHERE id=?").bind(id).run();
  }
  return reply({ok:true});
 }
 return fail("Not found",404);
}
export async function onRequest(context){
 const {request,env}=context;
 const auth=await verify(request,env);
 if(!auth.ok)return fail("Unauthorized: "+auth.reason,401);
 try{return await handle(request,env,context.params.path?.join("/")||"")}
 catch(e){console.error("Capella admin API error",e);return fail("Unable to load or update orders",500)}
}
