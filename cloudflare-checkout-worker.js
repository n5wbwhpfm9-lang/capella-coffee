// Capella Coffee Stripe Checkout Worker
// Set STRIPE_SECRET_KEY as an encrypted Cloudflare Worker secret.
const SITE = "https://copacapella.com";
const SHOP = SITE + "/";
const PRICES = {
  "0.5": { once:"price_1Ub9RvDaBLaitTQvJzn0oJ5o",weekly:"price_1Ub9RvDaBLaitTQvbwSj5Jrg",biweekly:"price_1Ub9RuDaBLaitTQvtirxmCMZ",monthly:"price_1Ub9RuDaBLaitTQvKOmTfxKZ" },
  "1": { once:"price_1Ub9RvDaBLaitTQv6yXi4TMM",weekly:"price_1Ub9RvDaBLaitTQvKAOJKqjd",biweekly:"price_1Ub9RuDaBLaitTQvxveuHpu2",monthly:"price_1Ub9RvDaBLaitTQv3KPPCcmm" }
};
// Private church payment-link price: $48 per 2 weeks = three 1-lb bags at $16 each.
const CHURCH_PRICE = "price_1UbT8XDaBLaitTQvJebMg5wr";
const SHIPPING_RATE = "shr_1Ub9svDaBLaitTQvjxVnZilj";
const json=(obj,status=200)=>new Response(JSON.stringify(obj),{status,headers:{"Content-Type":"application/json","Access-Control-Allow-Origin":SITE,"Vary":"Origin","Cache-Control":"no-store"}});

const priceSizes = Object.fromEntries(Object.entries(PRICES).flatMap(([size, frequencies]) => Object.values(frequencies).map(id => [id, size === "1" ? 16 : 8])));
async function stripeGet(path, env) {
  const response = await fetch("https://api.stripe.com/v1/" + path, {headers: {Authorization:"Bearer " + env.STRIPE_SECRET_KEY}});
  if (!response.ok) throw Error("Stripe lookup failed (" + response.status + ")");
  return response.json();
}
async function stripePost(path, fields, env) {
  const response = await fetch("https://api.stripe.com/v1/" + path, {method:"POST",headers:{Authorization:"Bearer " + env.STRIPE_SECRET_KEY,"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams(fields)});
  const result = await response.json().catch(()=>({}));
  if (!response.ok) throw Error("Stripe update failed (" + response.status + "): " + (result.error?.message||"Unknown error"));
  return result;
}
function checkoutPhone(session) {
  const raw=session.custom_fields?.find(x=>x.key==="contact_phone")?.text?.value||session.customer_details?.phone||"";
  const phone=String(raw).replace(/[^\d+()\-. ]/g,"").trim().slice(0,25);
  return phone.replace(/\D/g,"").length>=7?phone:null;
}
function nextRoastFriday(unixSeconds) {
  // Friday 15:00 America/Los_Angeles cutoff, daylight-saving aware.
  const date = new Date(unixSeconds * 1000);
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {timeZone:"America/Los_Angeles",year:"numeric",month:"2-digit",day:"2-digit",weekday:"short",hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).formatToParts(date).map(x=>[x.type,x.value]));
  const day = new Date(Date.UTC(+p.year, +p.month-1, +p.day));
  const weekday = day.getUTCDay();
  let offset = (5-weekday+7)%7;
  if (offset===0 && (+p.hour>15 || (+p.hour===15 && +p.minute>=0))) offset=7;
  day.setUTCDate(day.getUTCDate()+offset);
  return day.toISOString().slice(0,10);
}
async function verifyStripeSignature(payload, header, secret) {
  if (!header || !secret) return false;
  const parts=Object.fromEntries(header.split(",").map(x=>x.trim().split("=")));
  const timestamp=Number(parts.t);
  if (!Number.isFinite(timestamp) || Math.abs(Date.now()/1000-timestamp)>300) return false;
  const signatures=header.split(",").filter(x=>x.trim().startsWith("v1=")).map(x=>x.trim().slice(3));
  if (!signatures.length) return false;
  const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const signature=await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(parts.t+"."+payload));
  const hex=Array.from(new Uint8Array(signature),b=>b.toString(16).padStart(2,"0")).join("");
  return signatures.some(x=>x.length===hex.length && x.split("").reduce((diff,c,i)=>diff | (c.charCodeAt(0)^hex.charCodeAt(i)),0)===0);
}
async function savePaidOrder(env, event, details) {
  const {id, sessionId=null, paymentIntent=null, subscriptionId=null, name=null, email=null, phone=null, delivery, address=null, request=null, items, total=null, created}=details;
  if (!items.length) throw Error("No coffee line items found for paid order");
  if (!["shipping","pickup"].includes(delivery)) throw Error("Unknown delivery method");
  const existing=await env.DB.prepare("SELECT event_id FROM stripe_events WHERE event_id=?").bind(event.id).first();
  if (existing) return;
  const priorOrder=await env.DB.prepare("SELECT id FROM orders WHERE id=?").bind(id).first();
  if (priorOrder) {
    await env.DB.prepare("INSERT OR IGNORE INTO stripe_events(event_id,event_type) VALUES (?,?)").bind(event.id,event.type).run();
    return;
  }
  const order=env.DB.prepare(`INSERT OR IGNORE INTO orders
    (id,stripe_checkout_session_id,stripe_payment_intent_id,stripe_subscription_id,source,customer_name,customer_email,customer_phone,status,delivery_method,shipping_address_json,special_request,roast_window_date,amount_total_cents)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(id,sessionId,paymentIntent,subscriptionId,"stripe",name,email,phone,"paid",delivery,address?JSON.stringify(address):null,request,nextRoastFriday(created),total);
  const statements=[order,...items.map(item=>env.DB.prepare("INSERT INTO order_items (order_id,bag_size_oz,quantity,unit_price_cents,stripe_price_id) VALUES (?,?,?,?,?)").bind(id,item.oz,item.quantity,item.unitPrice,item.priceId)),env.DB.prepare("INSERT OR IGNORE INTO stripe_events(event_id,event_type) VALUES (?,?)").bind(event.id,event.type)];
  await env.DB.batch(statements);
}

function giftDate(first,index,cadence){
 const d=new Date(first+"T12:00:00Z");
 if(cadence==="weekly"||cadence==="biweekly")d.setUTCDate(d.getUTCDate()+(cadence==="weekly"?7:14)*index);
 else {const day=d.getUTCDate();d.setUTCDate(1);d.setUTCMonth(d.getUTCMonth()+index);const last=new Date(Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,0)).getUTCDate();d.setUTCDate(Math.min(day,last));d.setUTCDate(d.getUTCDate()+(5-d.getUTCDay()+7)%7)}
 return d.toISOString().slice(0,10);
}
async function saveGift(env,event,session){
 const m=session.metadata,n=Number(m.gift_count),quantity=Number(m.quantity),oz=m.bag_size==="0.5"?8:16;
 if(!Number.isInteger(n)||n<1||n>24||(!Number.isInteger(quantity)||quantity<1||quantity>20)||!["monthly","biweekly","weekly"].includes(m.gift_cadence))throw Error("Invalid gift metadata");
 const earliest=nextRoastFriday(event.created),first=m.gift_start&&m.gift_start>earliest?m.gift_start:earliest,id="gift_"+session.id;
 const prior=await env.DB.prepare("SELECT id FROM orders WHERE id=?").bind(id+"_1").first();
 if(!prior){
 const address=session.collected_information?.shipping_details?.address||session.shipping_details?.address;
 if(m.delivery==="shipping"&&!address)throw Error("Gift shipping address missing");
 const statements=[];
 for(let i=0;i<n;i++){
 const orderId=id+"_"+(i+1);
 statements.push(env.DB.prepare("INSERT INTO orders (id,stripe_checkout_session_id,stripe_payment_intent_id,source,customer_name,customer_email,customer_phone,status,delivery_method,shipping_address_json,special_request,roast_window_date,amount_total_cents) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)").bind(orderId,i===0?session.id:null,i===0?session.payment_intent:null,"stripe",m.gift_recipient,session.customer_details?.email,checkoutPhone(session),"paid",m.delivery,address?JSON.stringify(address):null,"Gift subscription · "+(i+1)+"/"+n+" · Roast: "+m.roast_preference+(m.gift_message?" · Gift message: "+m.gift_message:""),giftDate(first,i,m.gift_cadence),i===0?session.amount_total:0));
 statements.push(env.DB.prepare("INSERT INTO order_items (order_id,bag_size_oz,quantity,unit_price_cents,stripe_price_id) VALUES (?,?,?,?,?)").bind(orderId,oz,quantity,oz===8?1200:2000,PRICES[m.bag_size].once));
 }
 statements.push(env.DB.prepare("INSERT OR IGNORE INTO stripe_events(event_id,event_type) VALUES (?,?)").bind(event.id,event.type));
 await env.DB.batch(statements);
 }
 await sendOrderConfirmation(env,id+"_1");
}

async function processStripeEvent(event,env) {
  if (event.type==="checkout.session.completed" && event.data.object.mode==="payment") {
    const session=event.data.object;
    if (session.payment_status!=="paid") return;
    if(session.metadata?.gift_count){await saveGift(env,event,session);return;}
    const lines=await stripeGet("checkout/sessions/"+encodeURIComponent(session.id)+"/line_items?limit=100",env);
    const items=lines.data.filter(x=>priceSizes[x.price?.id]).map(x=>({oz:priceSizes[x.price.id],quantity:x.quantity,unitPrice:x.price.unit_amount,priceId:x.price.id}));
    const note=session.custom_fields?.find(x=>x.key==="special_request")?.text?.value||null;
    const roast=session.metadata?.roast_preference||"Light";
    const request="Roast: "+roast+(note?" · "+note:"");
    await savePaidOrder(env,event,{id:"checkout_"+session.id,sessionId:session.id,paymentIntent:session.payment_intent, name:session.customer_details?.name,email:session.customer_details?.email,phone:checkoutPhone(session),delivery:session.metadata?.delivery,address:session.collected_information?.shipping_details?.address||session.shipping_details?.address,request,items,total:session.amount_total,created:session.created});
    await sendOrderConfirmation(env,"checkout_"+session.id);
  }
  if (event.type==="checkout.session.completed" && event.data.object.mode==="subscription") {
    // Keep the optional phone on the subscription so every renewal order carries it.
    const session=event.data.object,phone=checkoutPhone(session),subscriptionId=typeof session.subscription==="string"?session.subscription:session.subscription?.id;
    if (!phone||!subscriptionId) return;
    await stripePost("subscriptions/"+encodeURIComponent(subscriptionId),{"metadata[contact_phone]":phone},env);
    // The first invoice.paid can arrive before this event; backfill that order.
    await env.DB.prepare("UPDATE orders SET customer_phone=? WHERE stripe_subscription_id=? AND customer_phone IS NULL").bind(phone,subscriptionId).run();
  }
  if (event.type==="invoice.paid") {
    const invoice=event.data.object;
    // Stripe sends an invoice.paid event for both initial and renewal subscription invoices.
    const subscriptionId=typeof invoice.subscription==="string"?invoice.subscription:invoice.parent?.subscription_details?.subscription;
    if (!subscriptionId) return;
    const subscription=await stripeGet("subscriptions/"+encodeURIComponent(subscriptionId),env);
    const delivery=subscription.metadata?.delivery;
    const invoiceLines=await stripeGet("invoices/"+encodeURIComponent(invoice.id)+"/lines?limit=100",env);
    const churchLine=invoiceLines.data.some(line=>(line.price?.id||line.pricing?.price_details?.price)===CHURCH_PRICE);
    const items=invoiceLines.data.map(line=>{
      const id=line.price?.id||line.pricing?.price_details?.price;
      if(id===CHURCH_PRICE)return {oz:16,quantity:3*(line.quantity||1),unitPrice:1600,priceId:id};
      return priceSizes[id]?{oz:priceSizes[id],quantity:line.quantity||1,unitPrice:line.price?.unit_amount||null,priceId:id}:null;
    }).filter(Boolean);
    const customer=await stripeGet("customers/"+encodeURIComponent(invoice.customer),env);
    await savePaidOrder(env,event,{id:"invoice_"+invoice.id,subscriptionId,paymentIntent:typeof invoice.payment_intent==="string"?invoice.payment_intent:null,name:customer.name,email:invoice.customer_email||customer.email,phone:subscription.metadata?.contact_phone||customer.phone||null,delivery:churchLine?"pickup":delivery,address:customer.shipping?.address||null,request:"Roast: "+(subscription.metadata?.roast_preference||"Light")+(subscription.metadata?.special_request?" · "+subscription.metadata.special_request:""),items,total:invoice.amount_paid,created:invoice.created});
    await sendOrderConfirmation(env,"invoice_"+invoice.id);
  }
}


function escapeHtml(value) {
 return String(value??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}
async function sendOrderConfirmation(env, orderId) {
 if(!env.RESEND_API_KEY) throw Error("RESEND_API_KEY is missing");
 const already=await env.DB.prepare("SELECT order_id FROM order_confirmation_emails WHERE order_id=?").bind(orderId).first();
 if(already) return;
 const order=await env.DB.prepare("SELECT * FROM orders WHERE id=?").bind(orderId).first();
 if(!order||order.status!=="paid"||!order.customer_email) throw Error("Paid order or customer email missing");
 const {results:items}=await env.DB.prepare("SELECT bag_size_oz,quantity FROM order_items WHERE order_id=?").bind(orderId).all();
 if(!items.length) throw Error("No items for order email");
 const lines=items.map(i=>i.quantity+" × "+(i.bag_size_oz===16?"1-pound":"½-pound")+" bag"+(i.quantity===1?"":"s"));
 const itemsHtml=lines.map(x=>"<li>"+escapeHtml(x)+"</li>").join("");
 const pickup=order.delivery_method==="pickup";
 const fulfillment=pickup?"We'll email you when your coffee is ready for pickup in Yakima.":"We'll email you when your coffee has shipped.";
 const greeting=order.id.startsWith("gift_")?"Hello,":order.customer_name?"Hi "+escapeHtml(order.customer_name.split(" ")[0])+",":"Hello,";
 const money=order.amount_total_cents==null?"":("<p><strong>Amount paid:</strong> $"+(order.amount_total_cents/100).toFixed(2)+"</p>");
 const giftInfo=order.id.startsWith("gift_")?"<p><strong>Prepaid gift:</strong> "+escapeHtml(order.special_request)+" · Recipient: "+escapeHtml(order.customer_name)+"</p>":"";
 const orderRows=items.map(i=>'<tr><td style="padding:12px 0;font:16px Georgia,serif;color:#382318">'+escapeHtml(i.quantity+' × Ethiopia Yirgacheffe · '+(i.bag_size_oz===16?'1 lb':'½ lb'))+'</td></tr>').join('');
 const html=`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;background:#f5f1ec;padding:20px 8px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:580px;background:#fffdfb;border-radius:16px"><tr><td align="center" style="padding:32px 28px 12px"><img src="https://copacapella.com/assets/capella-email-logo.png" alt="Capella Coffee Roasters" width="220" style="display:block;max-width:85%;height:auto;color:#b76b50;font:26px Georgia,serif"><div style="border-bottom:1px solid #d9a28f;margin-top:25px"></div></td></tr><tr><td style="padding:18px 32px 28px;font-family:Georgia,serif;color:#382318"><h1 style="text-align:center;font-size:30px;font-weight:normal;line-height:1.2">Your coffee order is confirmed!</h1><p style="font-size:16px;line-height:1.6">${greeting}</p>${giftInfo}<p style="font-size:16px;line-height:1.6">Thanks for ordering Capella Coffee. We're excited to roast something good for you.</p><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f7f2ed;border-radius:12px"><tr><td style="padding:20px 22px"><h2 style="font-size:22px;font-weight:normal;margin:0 0 12px">Your order</h2><table role="presentation" width="100%">${orderRows}<tr><td style="border-top:1px solid #ddc9bd;padding-top:12px"><strong>Amount paid: ${order.amount_total_cents==null?'':('$'+(order.amount_total_cents/100).toFixed(2))}</strong></td></tr></table><p style="font-size:15px"><strong>Delivery:</strong> ${pickup?'Free Yakima pickup':'USPS Priority Mail'}</p></td></tr></table><h2 style="font-size:22px;font-weight:normal;margin:26px 0 8px">Our roasting schedule</h2><p style="font-size:16px;line-height:1.6">We roast fresh coffee in small batches each Friday and Saturday. Orders placed before Friday at 3:00 PM Pacific are scheduled for that week's roasting window. Orders placed at or after the cutoff are scheduled for the following week.</p><p style="font-size:16px;line-height:1.6">${fulfillment}</p><p style="font-size:16px;line-height:1.6">Thanks for supporting our little Yakima roastery!</p><p style="text-align:center;font-size:16px;font-style:italic;margin-top:28px">Questions? Just reply to this email.</p><p style="text-align:center;font:13px Arial,sans-serif;color:#8b6c5c;line-height:1.7">Capella Coffee · Freshly roasted. Yakima born.<br><a href="mailto:hello@copacapella.com" style="color:#aa6049">hello@copacapella.com</a></p></td></tr><tr><td><img src="https://copacapella.com/assets/coffee-cherries-email.png" alt="Coffee cherries" width="580" style="display:block;width:100%;height:auto;opacity:.35;filter:grayscale(1)"></td></tr></table></td></tr></table></body></html>`;
 const response=await fetch("https://api.resend.com/emails",{method:"POST",headers:{"Authorization":"Bearer "+env.RESEND_API_KEY,"Content-Type":"application/json","Idempotency-Key":"capella-confirm-v2-"+orderId},body:JSON.stringify({from:"Capella Coffee <orders@copacapella.com>",to:[order.customer_email],reply_to:"hello@copacapella.com",subject:"Your Capella Coffee order is confirmed!",html})});
 const result=await response.json().catch(()=>({}));
 if(!response.ok) throw Error("Resend email failed ("+response.status+"): "+(result.message||"Unknown error"));
 await env.DB.prepare("INSERT OR IGNORE INTO order_confirmation_emails(order_id,resend_email_id) VALUES (?,?)").bind(orderId,result.id||null).run();
}

// ---- Subscriber self-serve pause (1–4 weeks) ----
// Flow: /pause asks for the subscriber's email -> we email a signed link (valid 2 hours)
// -> /pause/manage lists their subscriptions with "Pause 1–4 weeks" / "Resume now".
// Pausing uses Stripe pause_collection with behavior=void: renewals that fall inside the pause
// are voided, so no charge, no invoice.paid, and no order lands on the roast list.
const PAUSE_LINK_TTL = 2 * 3600;
const DAY = 86400;
async function pauseKey(env) {
  const secret = env.PAUSE_LINK_SECRET || ("pause-links|" + env.STRIPE_SECRET_KEY);
  return crypto.subtle.importKey("raw",new TextEncoder().encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
}
async function signPause(env, customerId, exp) {
  const sig = await crypto.subtle.sign("HMAC",await pauseKey(env),new TextEncoder().encode(customerId+"."+exp));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
}
async function pauseToken(env, customerId) {
  const exp = Math.floor(Date.now()/1000) + PAUSE_LINK_TTL;
  return customerId+"."+exp+"."+await signPause(env,customerId,exp);
}
async function readPauseToken(env, token) {
  const [customerId, exp, sig] = String(token||"").split(".");
  if (!/^cus_[A-Za-z0-9]+$/.test(customerId||"") || !/^\d+$/.test(exp||"") || !sig) return null;
  if (Number(exp) < Date.now()/1000) return null;
  const expected = await signPause(env, customerId, exp);
  if (expected.length !== sig.length) return null;
  let diff = 0; for (let i=0;i<sig.length;i++) diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0 ? customerId : null;
}
function pausePage(title, body, status=200) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)} · Capella Coffee</title><style>
body{margin:0;background:#f5f1ec;font-family:Georgia,serif;color:#382318}main{max-width:520px;margin:40px auto;background:#fffdfb;border-radius:16px;padding:32px 28px}
h1{font-weight:normal;font-size:28px;margin:0 0 16px}p{line-height:1.6}input{width:100%;box-sizing:border-box;padding:12px;border:1px solid #d9c3b6;border-radius:8px;font:16px Georgia,serif}
button{background:#aa6049;color:#fff;border:0;border-radius:999px;padding:11px 20px;font:15px Georgia,serif;cursor:pointer;margin:6px 6px 0 0}button.alt{background:#fff;color:#aa6049;border:1px solid #aa6049}
.sub{background:#f7f2ed;border-radius:12px;padding:16px 18px;margin:16px 0}.muted{color:#8b6c5c;font-size:14px}a{color:#aa6049}</style></head>
<body><main><img src="https://copacapella.com/assets/capella-email-logo.png" alt="Capella Coffee" width="180" style="display:block;margin:0 auto 20px"><h1>${escapeHtml(title)}</h1>${body}<p class="muted">Questions? <a href="mailto:hello@copacapella.com">hello@copacapella.com</a></p></main></body></html>`;
  return new Response(html,{status,headers:{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","X-Frame-Options":"DENY","Referrer-Policy":"no-referrer"}});
}
const fmtDate = unix => new Date(unix*1000).toLocaleDateString("en-US",{timeZone:"America/Los_Angeles",weekday:"short",month:"short",day:"numeric"});
const fmtFriday = iso => new Date(iso+"T12:00:00Z").toLocaleDateString("en-US",{timeZone:"UTC",weekday:"short",month:"short",day:"numeric"});
function nextRenewal(sub) { return sub.current_period_end || sub.items?.data?.[0]?.current_period_end || null; }
function describeSub(sub) {
  const m = sub.metadata||{};
  const church = sub.items?.data?.some(i=>i.price?.id===CHURCH_PRICE);
  if (church) return "3 × 1 lb every two weeks (pickup)";
  const size = m.bag_size==="0.5"?"½ lb":"1 lb", freq = {weekly:"every week",biweekly:"every two weeks",monthly:"every month"}[m.frequency]||"recurring";
  return (m.quantity||"1")+" × "+size+" "+freq+(m.delivery==="pickup"?" (pickup)":" (shipped)");
}
async function customerSubs(env, customerId) {
  const list = await stripeGet("subscriptions?status=active&limit=20&customer="+encodeURIComponent(customerId),env);
  return list.data;
}
async function handlePause(request, env, url) {
  if (!env.STRIPE_SECRET_KEY || !env.RESEND_API_KEY || !env.DB) return pausePage("Pausing is unavailable","<p>Please email us and we'll pause your coffee for you.</p>",503);
  const form = request.method==="POST" ? await request.formData() : null;

  if (url.pathname==="/pause" && request.method==="GET") {
    return pausePage("Pause your coffee",`<p>Heading out of town? Need a little break from your coffee deliveries? Pause your subscription for up to four weeks, and we'll automatically resume when your pause ends.</p><p>Enter the email you used at checkout, and we'll send you a secure link.</p>
<form method="post" action="/pause/request"><input type="email" name="email" required autocomplete="email" placeholder="you@example.com" maxlength="200"><button type="submit">Email me a link</button></form>
<p class="muted">To cancel or update your card, use <a href="https://billing.stripe.com/p/login/4gM5kD4gGbhQg9wfeJdwc00">Manage subscription</a>.</p>`);
  }

  if (url.pathname==="/pause/request" && request.method==="POST") {
    const email = String(form.get("email")||"").trim().toLowerCase().slice(0,200);
    const done = pausePage("Check your email","<p>If that email has an active Capella subscription, a link to pause it is on its way. It works for 2 hours.</p>");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return done;
    const escaped = email.replace(/\\/g,"\\\\").replace(/'/g,"\\'");
    const customers = await stripeGet("customers/search?limit=10&query="+encodeURIComponent("email:'"+escaped+"'"),env);
    for (const c of customers.data) {
      if (!(await customerSubs(env,c.id)).length) continue;
      const link = url.origin+"/pause/manage?t="+encodeURIComponent(await pauseToken(env,c.id));
      const bucket = Math.floor(Date.now()/600000); // at most one email per customer per 10 minutes
      const html = `<div style="font-family:Georgia,serif;color:#382318;max-width:520px;margin:auto;padding:24px"><h1 style="font-weight:normal">Pause your Capella coffee</h1><p>Use the button below to pause your subscription for one to four weeks. The link works for 2 hours.</p><p><a href="${escapeHtml(link)}" style="display:inline-block;background:#aa6049;color:#fff;padding:12px 22px;border-radius:999px;text-decoration:none">Pause my coffee</a></p><p style="color:#8b6c5c;font-size:14px">Didn't ask for this? You can ignore this email; nothing changes.</p></div>`;
      const r = await fetch("https://api.resend.com/emails",{method:"POST",headers:{"Authorization":"Bearer "+env.RESEND_API_KEY,"Content-Type":"application/json","Idempotency-Key":"capella-pause-link-"+c.id+"-"+bucket},body:JSON.stringify({from:"Capella Coffee <orders@copacapella.com>",to:[c.email],reply_to:"hello@copacapella.com",subject:"Your link to pause Capella coffee",html})});
      if (!r.ok && r.status!==409) console.error("Pause link email failed",r.status);
    }
    return done;
  }

  const token = url.searchParams.get("t") || form?.get("t");
  const customerId = await readPauseToken(env, token);
  if (!customerId) return pausePage("Link expired","<p>This link has expired or isn't valid. <a href=\"/pause\">Get a new link</a>.</p>",403);

  if (url.pathname==="/pause/manage" && request.method==="GET") {
    const subs = await customerSubs(env, customerId);
    if (!subs.length) return pausePage("No active subscription","<p>We couldn't find an active subscription on this account.</p>");
    const cards = subs.map(sub=>{
      const resumes = sub.pause_collection?.resumes_at, renewal = nextRenewal(sub);
      const status = resumes ? `<p><strong>Paused</strong> until ${fmtDate(resumes)}. Deliveries resume after that.</p>` : (renewal?`<p class="muted">Next charge ${fmtDate(renewal)}, for the ${fmtFriday(nextRoastFriday(renewal))} roast.</p>`:"");
      const actions = resumes
        ? `<button name="weeks" value="0" class="alt">Resume now</button>`
        : `<button name="weeks" value="1">Pause 1 week</button><button name="weeks" value="2">Pause 2 weeks</button><button name="weeks" value="3">Pause 3 weeks</button><button name="weeks" value="4">Pause 4 weeks</button>`;
      return `<div class="sub"><strong>${escapeHtml(describeSub(sub))}</strong>${status}<form method="post" action="/pause/apply"><input type="hidden" name="t" value="${escapeHtml(token)}"><input type="hidden" name="sub" value="${escapeHtml(sub.id)}">${actions}</form></div>`;
    }).join("");
    return pausePage("Pause your coffee",`<p>Any delivery that would be charged during the pause is skipped and not billed. Your subscription picks up again automatically.</p>${cards}`);
  }

  if (url.pathname==="/pause/apply" && request.method==="POST") {
    const subId = String(form.get("sub")||""), weeks = Number(form.get("weeks"));
    if (![0,1,2,3,4].includes(weeks) || !/^sub_[A-Za-z0-9]+$/.test(subId)) return pausePage("Something went wrong","<p>Please go back and try again.</p>",400);
    const sub = await stripeGet("subscriptions/"+encodeURIComponent(subId),env);
    if (sub.customer!==customerId || sub.status!=="active") return pausePage("Something went wrong","<p>We couldn't find that subscription.</p>",404);
    const back = `<p><a href="/pause/manage?t=${encodeURIComponent(token)}">Back to your subscription</a></p>`;
    const customer = await stripeGet("customers/"+encodeURIComponent(customerId),env);
    if (weeks===0) {
      await stripePost("subscriptions/"+encodeURIComponent(subId),{"pause_collection":""},env);
      await env.DB.prepare("INSERT INTO subscription_pauses (stripe_subscription_id,customer_email,weeks,resumes_at) VALUES (?,?,0,NULL)").bind(subId,customer.email||null).run().catch(e=>console.error("pause log",e));
      return pausePage("You're back on",`<p>Your subscription is active again. Your next delivery follows your normal schedule.</p>${back}`);
    }
    const resumesAt = Math.floor(Date.now()/1000) + weeks*7*DAY;
    await stripePost("subscriptions/"+encodeURIComponent(subId),{"pause_collection[behavior]":"void","pause_collection[resumes_at]":String(resumesAt),"metadata[paused_by]":"customer"},env);
    await env.DB.prepare("INSERT INTO subscription_pauses (stripe_subscription_id,customer_email,weeks,resumes_at) VALUES (?,?,?,?)").bind(subId,customer.email||null,weeks,new Date(resumesAt*1000).toISOString()).run().catch(e=>console.error("pause log",e));
    return pausePage("Your coffee is paused",`<p>You're paused for ${weeks} ${weeks===1?"week":"weeks"}, until ${fmtDate(resumesAt)}. Nothing will be charged or roasted for you until then, and it restarts on its own.</p><p>Changed your mind? Use "Resume now" on your subscription page.</p>${back}`);
  }
  return pausePage("Not found","<p><a href=\"/pause\">Go to the pause page</a>.</p>",404);
}

export default {
 async fetch(request,env){
  const pauseUrl=new URL(request.url);
  if(pauseUrl.pathname==="/pause"||pauseUrl.pathname.startsWith("/pause/")){
    try{return await handlePause(request,env,pauseUrl)}
    catch(e){console.error("Pause flow failed",e);return pausePage("Something went wrong","<p>Please try again, or email us and we'll pause it for you.</p>",500)}
  }
  if(request.method==="OPTIONS") return new Response(null,{status:204,headers:{"Access-Control-Allow-Origin":SITE,"Access-Control-Allow-Methods":"POST, OPTIONS","Access-Control-Allow-Headers":"Content-Type","Access-Control-Max-Age":"600","Vary":"Origin"}});
  const url=new URL(request.url);
  if(url.pathname==="/stripe-webhook" && request.method==="POST") {
    if(!env.DB || !env.STRIPE_WEBHOOK_SECRET) return new Response("Webhook not configured",{status:503});
    const raw=await request.text();
    if(!await verifyStripeSignature(raw,request.headers.get("Stripe-Signature"),env.STRIPE_WEBHOOK_SECRET)) return new Response("Invalid signature",{status:400});
    try {await processStripeEvent(JSON.parse(raw),env);return new Response("ok",{status:200})}
    catch(e){console.error("Stripe webhook processing failed",e);return new Response("Processing failed",{status:500})}
  }
  if(url.pathname==="/gift-ready"&&request.method==="GET")return json({ready:true,version:2,max_quantity:20,pause_weeks:4});
  if(url.pathname!=="/checkout"||request.method!=="POST") return json({error:"Not found"},404);
  if(request.headers.get("Origin")!==SITE) return json({error:"Origin not allowed"},403);
  if(!env.STRIPE_SECRET_KEY) return json({error:"Checkout is not configured"},503);
  let input;
  try{input=await request.json()}catch{return json({error:"Invalid request"},400)}
  const size=String(input.size),frequency=String(input.frequency),delivery=String(input.delivery);
  const roastPreference=["Light","Medium","Dark"].includes(input.roast_preference)?input.roast_preference:"Light";
  const quantity=Number(input.quantity||1);
  if(!Number.isInteger(quantity)||quantity<1||quantity>20)return json({error:"Invalid bag quantity"},400);
  const price=PRICES[size]?.[frequency];
  if(!price||!["shipping","pickup"].includes(delivery))return json({error:"Invalid purchase selection"},400);
  const months=Number(input.gift_months||0),cadence=input.gift_cadence;
  const giftCount=months?months*({weekly:4,biweekly:2,monthly:1}[cadence]||0):Number(input.gift_count||0);
  const giftStart=String(input.gift_start||"");
  if(months&&(![1,3,6].includes(months)||!giftCount))return json({error:"Invalid gift duration"},400);
  if(giftStart){const d=new Date(giftStart+"T12:00:00Z");if(!/^\d{4}-\d{2}-\d{2}$/.test(giftStart)||!Number.isFinite(+d)||d.toISOString().slice(0,10)!==giftStart||d.getUTCDay()!==5||giftStart<nextRoastFriday(Date.now()/1000)||+d>Date.now()+366*86400000)return json({error:"Choose an available Friday roast date"},400);}
  if(giftCount&&(!Number.isInteger(giftCount)||giftCount<1||giftCount>24||frequency!=="once"||!["monthly","biweekly","weekly"].includes(cadence)||typeof input.gift_recipient!=="string"||!input.gift_recipient.trim()||input.gift_recipient.length>100||String(input.gift_message||"").length>255))return json({error:"Invalid gift selection"},400);
  const subscription=frequency!=="once";
  const params=new URLSearchParams();
  params.set("mode",subscription?"subscription":"payment");
  params.set("line_items[0][price]",price);
  params.set("line_items[0][quantity]",String(quantity));
  params.set("success_url",SHOP+"?checkout=success");
  params.set("cancel_url",SHOP+"?checkout=cancelled");
  params.set("allow_promotion_codes","true");
  params.set("custom_fields[0][key]","special_request");
  params.set("custom_fields[0][label][type]","custom");
  params.set("custom_fields[0][label][custom]","Special requests (optional)");
  params.set("custom_fields[0][type]","text");
  params.set("custom_fields[0][optional]","true");
  params.set("custom_fields[0][text][maximum_length]","255");
  params.set("custom_fields[1][key]","contact_phone");
  params.set("custom_fields[1][label][type]","custom");
  params.set("custom_fields[1][label][custom]","Phone number (optional)");
  params.set("custom_fields[1][type]","text");
  params.set("custom_fields[1][optional]","true");
  params.set("custom_fields[1][text][maximum_length]","25");
  params.set("billing_address_collection","auto");
  if(!subscription) params.set("customer_creation","always");
  params.set("metadata[delivery]",delivery);
  params.set("metadata[roast_preference]",roastPreference);
  params.set("metadata[bag_size]",size);
  params.set("metadata[quantity]",String(quantity));
  params.set("metadata[frequency]",frequency);
  if(subscription){
    params.set("subscription_data[metadata][delivery]",delivery);
    params.set("subscription_data[metadata][roast_preference]",roastPreference);
    params.set("subscription_data[metadata][bag_size]",size);
    params.set("subscription_data[metadata][quantity]",String(quantity));
    params.set("subscription_data[metadata][frequency]",frequency);
  }
  if(giftCount){
    params.delete("line_items[0][price]");params.set("line_items[0][price_data][currency]","usd");params.set("line_items[0][price_data][unit_amount]",String(((size==="0.5"?1200:2000)*quantity+(delivery==="shipping"?1000:0))*giftCount));params.set("line_items[0][price_data][product_data][name]","Capella prepaid gift — "+giftCount+" deliveries"+(delivery==="shipping"?" (shipping included)":""));params.set("line_items[0][quantity]","1");params.delete("allow_promotion_codes");params.set("payment_method_types[0]","card");params.set("metadata[gift_count]",String(giftCount));params.set("metadata[gift_start]",giftStart);params.set("metadata[gift_cadence]",input.gift_cadence);params.set("metadata[gift_recipient]",input.gift_recipient.trim());params.set("metadata[gift_message]",String(input.gift_message||""));
  }
  if(delivery==="shipping"){
    params.set("shipping_address_collection[allowed_countries][0]","US");
    if(subscription){
      // Recurring line item: $10 is charged again on every subscription invoice.
      params.set("line_items[1][price_data][currency]","usd");
      params.set("line_items[1][price_data][unit_amount]","1000");
      params.set("line_items[1][price_data][product_data][name]","USPS Priority Mail shipping");
      params.set("line_items[1][price_data][recurring][interval]",frequency==="monthly"?"month":"week");
      params.set("line_items[1][price_data][recurring][interval_count]",frequency==="biweekly"?"2":"1");
      params.set("line_items[1][quantity]","1");
    } else {
      if(!giftCount)params.set("shipping_options[0][shipping_rate]",SHIPPING_RATE);
    }
  }
  try{
    const response=await fetch("https://api.stripe.com/v1/checkout/sessions",{method:"POST",headers:{"Authorization":"Bearer "+env.STRIPE_SECRET_KEY,"Content-Type":"application/x-www-form-urlencoded"},body:params});
    const result=await response.json();
    if(!response.ok){console.error("Stripe Checkout error",result.error?.message);return json({error:"Could not start checkout. Please try again."},502)}
    return json({url:result.url});
  }catch(e){console.error(e);return json({error:"Checkout temporarily unavailable"},502)}
 }
};
