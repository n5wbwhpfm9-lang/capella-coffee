(()=>{const $=id=>document.getElementById(id);let recurring=false;let windowDate="";
const escape=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
function contact(o){
 const email=String(o.customer_email||"").trim();
 const phone=String(o.customer_phone||"").trim();
 const digits=phone.replace(/[^0-9]/g,"");
 const mail=email?'<a href="mailto:'+encodeURIComponent(email)+'">'+escape(email)+'</a>':"";
 const call=/^[+0-9 ().-]+$/.test(phone)&&digits.length>=7&&digits.length<=15?'<a href="tel:'+(phone.startsWith("+")?"+":"")+digits+'">'+escape(phone)+'</a>':escape(phone);
 return [mail,call].filter(Boolean).join(" · ");
}
const notice=(message,error=false)=>{$("appStatus").className="notice "+(error?"error":"success");$("appStatus").textContent=message};
async function api(path,options={}){const res=await fetch("/api/"+path,{...options,headers:{"Content-Type":"application/json",...(options.headers||{})}});let data;try{data=await res.json()}catch{throw Error("Backend returned HTTP "+res.status+(res.redirected?" (redirected)":"")+" instead of JSON. "+(res.redirected||res.status===401||res.status===403?"Sign in again in your browser.":res.status===404?"API route missing.":res.status>=500?"Cloudflare backend error.":"Check Pages deployment and API routing."))}if(!res.ok)throw Error(data.error||"Request failed (HTTP "+res.status+")");return data}
function updateGreeting(){const hour=Number(new Intl.DateTimeFormat("en-US",{timeZone:"America/Los_Angeles",hour:"numeric",hourCycle:"h23"}).format(new Date()));$("timeGreeting").textContent="Good "+(hour<12?"morning":hour<17?"afternoon":"evening")+", Jadyn."}
updateGreeting();setInterval(updateGreeting,60000);document.addEventListener("visibilitychange",()=>{if(!document.hidden)updateGreeting()});
function shippingAddress(o){if(o.delivery_method!=="shipping")return "";try{const a=JSON.parse(o.shipping_address_json||"null");if(!a)return "";return [a.line1,a.line2,[a.city,a.state,a.postal_code].filter(Boolean).join(", "),a.country].filter(Boolean).join(" | ")}catch{return ""}}
function tracking(o){return String(o.notes||"").match(/(?:^|\n)USPS tracking: ([^\n]+)/)?.[1]||""}
function renderShipping(rows){$("shippingCount").textContent=rows.length?"("+rows.length+")":"";$("shippingQueue").innerHTML=rows.length?rows.map(o=>`<article class="shipping-card"><h3>${escape(o.customer_name||o.customer_email||"Customer")}</h3><p class="sub">${contact(o)} · Roast ${escape(o.roast_window_date)} · ${escape(o.fulfillment_status)}</p><p><strong>${o.one_pound_bags||0} × 1 lb · ${o.half_pound_bags||0} × ½ lb</strong></p>${o.special_request?"<p class='sub'>"+escape(o.special_request)+"</p>":""}<address>${escape(shippingAddress(o)||"No shipping address on file — verify before purchasing postage.").split(" | ").join("<br>")}</address><div class="shipping-actions"><button class="secondary" type="button" data-copy-address="${escape(o.id)}" ${shippingAddress(o)?"":"disabled"}>Copy address</button><input aria-label="USPS tracking number for ${escape(o.customer_name||"customer")}" placeholder="USPS tracking number" data-tracking-input="${escape(o.id)}" value="${escape(tracking(o))}"><button type="button" class="secondary" data-save-tracking="${escape(o.id)}">Save tracking</button><button type="button" data-ship-order="${escape(o.id)}">Mark shipped</button></div></article>`).join(""):'<p class="sub">No shipping orders awaiting fulfillment.</p>'}
document.querySelectorAll("[data-app-tab]").forEach(b=>b.addEventListener("click",()=>{const ship=b.dataset.appTab==="shipping";$("productionView").hidden=ship;$("shippingView").hidden=!ship;document.querySelectorAll("[data-app-tab]").forEach(x=>{x.classList.toggle("active",x===b);x.setAttribute("aria-selected",String(x===b))})}));
document.addEventListener("click",async e=>{const save=e.target.closest("[data-save-tracking]"),ship=e.target.closest("[data-ship-order]");if(!save&&!ship)return;const id=(save||ship).dataset.saveTracking||(save||ship).dataset.shipOrder;const input=Array.from(document.querySelectorAll("[data-tracking-input]")).find(x=>x.dataset.trackingInput===id);const number=input?.value.trim()||"";if(ship&&!number){alert("Save a USPS tracking number before marking this order shipped.");return}if(ship&&!confirm("Mark this order shipped? It will move to Completed Orders."))return;try{await api("orders/"+encodeURIComponent(id),{method:"PATCH",body:JSON.stringify(ship?{tracking_number:number,fulfillment_status:"shipped"}:{tracking_number:number})});await load()}catch(err){alert(err.message)}});
async function load(){try{const data=await api("dashboard");windowDate=data.window;$("windowLabel").textContent=data.window;$("oneCount").textContent=data.summary.one_pound_bags;$("halfCount").textContent=data.summary.half_pound_bags;$("bagCount").textContent=data.summary.total_bags;$("poundCount").textContent=data.summary.total_roasted_pounds;const orders=data.orders||[];const outstanding=data.outstanding||[];window._capellaOrders=[...orders,...outstanding,...(data.completed||[]),...(data.shipping||[]),...(data.upcoming||[])];renderShipping(data.shipping||[]);const renderRows=rows=>rows.length?rows.map(o=>`<tr><td><strong>${escape(o.customer_name||o.customer_email||"Customer")}</strong> <span class="order-kind ${o.stripe_subscription_id||String(o.id).startsWith("rec_")||String(o.id).startsWith("invoice_")?"recurring":"one-time"}">${o.stripe_subscription_id||String(o.id).startsWith("rec_")||String(o.id).startsWith("invoice_")?"Recurring":"One-time"}</span><div class="sub">${contact(o)} · ${escape(o.source)} · Roast ${escape(o.roast_window_date)}${o.roast_window_date<windowDate&&!["shipped","picked_up"].includes(o.fulfillment_status)?" · OVERDUE":""}</div>${o.special_request?"<div class='sub'>Note: "+escape(o.special_request)+"</div>":""}${shippingAddress(o)?"<div class=\'sub shipping-address\'>Ship to: "+escape(shippingAddress(o))+"</div><button type=\'button\' class=\'secondary\' data-copy-address=\'"+escape(o.id)+"\'>Copy address</button>":""}</td><td>${o.one_pound_bags?o.one_pound_bags+" × 1 lb ":""}${o.half_pound_bags?o.half_pound_bags+" × ½ lb":""}</td><td>${escape(o.delivery_method)}<div class="sub">${escape(o.status)}</div>${o.source==="manual"&&o.status!=="paid"?"<button class='secondary' data-paid='"+escape(o.id)+"'>Mark paid</button>":""}</td><td><select class="statusselect" data-status="${escape(o.id)}">${["pending","roasted","packed","shipped","picked_up"].map(x=>`<option value="${x}" ${x===o.fulfillment_status?"selected":""}>${x.replace("_"," ")}</option>`).join("")}</select></td></tr>`).join(""):'<tr><td colspan="4" class="empty">No orders.</td></tr>';$("ordersBody").innerHTML=renderRows(orders);$("outstandingBody").innerHTML=renderRows(outstanding);$("completedBody").innerHTML=renderRows(data.completed||[]);$("upcomingBody").innerHTML=renderRows(data.upcoming||[]);$("upcomingCount").textContent="("+(data.upcoming||[]).length+")";
$("recurringBody").innerHTML=data.plans?.length?data.plans.map(p=>`<tr><td>${escape(p.customer_name)}</td><td>${p.quantity} × ${p.bag_size_oz===16?"1 lb":"½ lb"}</td><td>Every ${p.interval_weeks} week(s)<div class="sub">From ${escape(p.start_friday)}</div></td><td>${escape(p.payment_method)}</td><td><button class="secondary" data-toggle="${escape(p.id)}" data-active="${p.active}">${p.active?"Cancel":"Resume"}</button></td></tr>`).join(""):'<tr><td colspan="5" class="empty">No custom recurring orders yet.</td></tr>';notice("Connected securely. Showing live orders for "+data.window+".");}catch(e){notice(e.message+". Check Cloudflare Pages DB binding and Access configuration.",true)}}
document.addEventListener("click",e=>{const b=e.target.closest("[data-copy-address]");if(!b)return;const order=(window._capellaOrders||[]).find(o=>o.id===b.dataset.copyAddress);if(order){const addr=shippingAddress(order);if(addr)navigator.clipboard.writeText([order.customer_name,addr].filter(Boolean).join(" | ")).then(()=>{b.textContent="Copied!"}).catch(()=>alert("Unable to copy address"));}});
$("newOrder").onclick=()=>open(false);$("newRecurring").onclick=()=>open(true);
function open(isRecurring){recurring=isRecurring;$("orderForm").reset();$("formTitle").textContent=isRecurring?"Add recurring order":"Add custom order";$("frequencyLabel").hidden=!isRecurring;$("scheduleLabel").firstChild.textContent=isRecurring?"First roast Friday":"Roast Friday";$("orderForm").elements.roast_window_date.value=windowDate||new Date().toISOString().slice(0,10);$("orderDialog").showModal()}
$("cancelForm").onclick=()=>$("orderDialog").close();
$("orderForm").onsubmit=async e=>{e.preventDefault();const x=Object.fromEntries(new FormData(e.target));x.quantity=Number(x.quantity);x.bag_size_oz=Number(x.bag_size_oz);x.unit_price_cents=Math.round(Number(x.price_dollars)*100);x.interval_weeks=Number(x.interval_weeks||2);if(recurring)x.start_friday=x.roast_window_date;else x.special_request=x.notes;const btn=$("saveForm");btn.disabled=true;try{await api(recurring?"recurring":"orders",{method:"POST",body:JSON.stringify(x)});$("orderDialog").close();await load()}catch(err){alert(err.message)}finally{btn.disabled=false}};
document.addEventListener("change",async e=>{const id=e.target.dataset.status;if(!id)return;try{await api("orders/"+encodeURIComponent(id),{method:"PATCH",body:JSON.stringify({fulfillment_status:e.target.value})});await load()}catch(err){alert(err.message)}});
document.addEventListener("click",async e=>{const paid=e.target.closest("[data-paid]");const toggle=e.target.closest("[data-toggle]");if(!paid&&!toggle)return;try{if(paid){if(!confirm("Confirm payment received?"))return;await api("orders/"+encodeURIComponent(paid.dataset.paid),{method:"PATCH",body:JSON.stringify({payment_status:"paid"})})}else{const cancelling=toggle.dataset.active==="1";if(cancelling&&!confirm("Cancel this recurring order? Future unpaid roast orders will be cancelled. Paid or fulfilled orders will remain unchanged."))return;await api("recurring/"+encodeURIComponent(toggle.dataset.toggle),{method:"PATCH",body:JSON.stringify({active:!cancelling})})}await load()}catch(err){alert(err.message)}});
$("sendTestEmail").onclick=async()=>{const email=prompt("Send test confirmation to which authorized admin email?","craig_harris@mac.com");if(!email)return;const button=$("sendTestEmail");button.disabled=true;try{const result=await api("test-email",{method:"POST",body:JSON.stringify({email:email.trim()})});notice(result.message)}catch(e){notice(e.message,true)}finally{button.disabled=false}};

const dollars=n=>"$"+(Number(n||0)/100).toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2});
const monthLocal=()=>{const parts=new Intl.DateTimeFormat("en-US",{timeZone:"America/Los_Angeles",year:"numeric",month:"2-digit"}).formatToParts(new Date());const v=Object.fromEntries(parts.map(p=>[p.type,p.value]));return v.year+"-"+v.month};
$("financeMonth").value=monthLocal();
async function loadFinances(){
 try{const data=await api("finances?month="+encodeURIComponent($("financeMonth").value));
 $("financeSales").textContent=dollars(data.revenue.gross_cents);
 $("financeExpenses").textContent=dollars(data.expense_total_cents);
 $("financeMargin").textContent=dollars(data.unadjusted_margin_cents);
 $("financeOrders").textContent=data.revenue.order_count;
 $("financeNote").textContent=data.needsSetup?"Database setup needed: run database/finance-migration.sql in Cloudflare D1.":data.notes;
 $("expenseRows").innerHTML=data.expenses.length?data.expenses.map(e=>'<tr><td>'+escape(e.expense_date)+'</td><td>'+escape(e.category.replaceAll("_"," "))+'</td><td>'+escape([e.vendor,e.description].filter(Boolean).join(" · "))+'</td><td>'+dollars(e.amount_cents)+'</td></tr>').join(""):'<tr><td colspan="4" class="empty">No expenses recorded for this month.</td></tr>';
 }catch(e){$("financeNote").textContent="Could not load finances: "+e.message}
}
$("financeMonth").onchange=loadFinances;
$("addExpense").onclick=()=>{$("expenseForm").reset();$("expenseForm").elements.expense_date.value=new Date().toLocaleDateString("en-CA");$("expenseDialog").showModal()};
$("cancelExpense").onclick=()=>$("expenseDialog").close();
$("expenseForm").onsubmit=async e=>{e.preventDefault();const x=Object.fromEntries(new FormData(e.target));x.amount_cents=Math.round(Number(x.amount_dollars)*100);const b=$("saveExpense");b.disabled=true;try{await api("finances/expenses",{method:"POST",body:JSON.stringify(x)});$("expenseDialog").close();await loadFinances()}catch(err){alert(err.message)}finally{b.disabled=false}};
loadFinances();
$("reportMonth").value=monthLocal();
async function loadMonthlyReport(){
 try{
 const data=await api("monthly-report?month="+encodeURIComponent($("reportMonth").value)),c=data.current,p=data.previous;
 $("reportRevenue").textContent=dollars(c.gross_cents);
 $("reportOrders").textContent=c.orders;
 $("reportPounds").textContent=(c.one_lb+c.half_lb/2).toLocaleString("en-US",{maximumFractionDigits:1});
 $("reportRecurring").textContent=c.recurring_orders;
 $("reportExpenses").textContent=dollars(c.expense_total_cents);
 $("reportMargin").textContent=dollars(c.unadjusted_margin_cents);
 const change=c.gross_cents-p.gross_cents;
 $("reportComparison").textContent="Compared with "+p.month+": "+(change>=0?"+":"−")+dollars(Math.abs(change))+" in paid sales · "+(c.orders-p.orders>=0?"+":"")+(c.orders-p.orders)+" orders.";
 $("reportCategories").innerHTML=c.expenses.length?c.expenses.map(e=>"<div>"+escape(e.category.replaceAll("_"," "))+": "+dollars(e.total_cents)+"</div>").join(""):"No expenses recorded.";
 $("reportNote").textContent=c.needsSetup?"Expense table needs setup. "+data.note:data.note;
 }catch(e){$("reportNote").textContent="Could not load report: "+e.message}
}
$("reportMonth").onchange=loadMonthlyReport;
loadMonthlyReport();



$("bankMonth").value=monthLocal();
let bankConnected=false,bankBusy=false;
async function bankStatus(){
 try{const d=await api("bank/status");bankConnected=d.connected;$("bankConnect").disabled=d.connected;$("bankSync").hidden=!d.connected;$("bankDisconnect").hidden=!d.connected;$("bankStatus").textContent=d.connected?"Connected: "+d.label:"No bank connected.";if(d.connected)await bankTransactions()}
 catch(e){$("bankStatus").textContent="Bank setup: "+e.message+" — tap Connect to retry.";$("bankConnect").disabled=false}
}
async function bankTransactions(){
 if(!bankConnected||bankBusy)return;
 bankBusy=true;$("bankSync").disabled=true;
 $("bankRows").innerHTML='<tr><td colspan="3">Loading bank activity…</td></tr>';
 $("bankIn").textContent=$("bankOut").textContent="—";
 try{const d=await api("bank/transactions?month="+encodeURIComponent($("bankMonth").value));let incoming=0,outgoing=0;
 for(const t of d.transactions){if(!t.pending){if(t.amount_cents<0)incoming-=t.amount_cents;else outgoing+=t.amount_cents}}
 $("bankIn").textContent=dollars(incoming);$("bankOut").textContent=dollars(outgoing);
 $("bankRows").innerHTML=d.transactions.length?d.transactions.sort((a,b)=>b.date.localeCompare(a.date)).map(t=>"<tr><td>"+escape(t.date)+"</td><td>"+escape(t.name)+"<div class='sub'>"+escape(t.pending?"Pending":t.category.replaceAll("_"," "))+"</div></td><td>"+(t.amount_cents>0?"−":"+")+dollars(Math.abs(t.amount_cents))+"</td></tr>").join(""):'<tr><td colspan="3">No transactions for this month.</td></tr>';
 $("bankStatus").textContent="Connected: "+d.label+(d.truncated?" · Results limited; totals incomplete.":" · Latest available bank data.");
 }catch(e){$("bankRows").innerHTML='<tr><td colspan="3">Bank data unavailable.</td></tr>';$("bankStatus").textContent=e.message==="Plaid: PRODUCT_NOT_READY"?"Plaid is preparing your transactions. Try again in a few minutes.":e.message}
 finally{bankBusy=false;$("bankSync").disabled=false}
}
function loadPlaidLink(){return new Promise((resolve,reject)=>{if(window.Plaid)return resolve();const script=document.createElement("script");script.src="https://cdn.plaid.com/link/v2/stable/link-initialize.js";script.onload=resolve;script.onerror=()=>reject(Error("Unable to load Plaid Link. Check browser content blockers."));document.head.appendChild(script)})}
$("bankConnect").onclick=async()=>{
 $("bankConnect").disabled=true;
 try{$("bankStatus").textContent="Preparing secure bank connection…";const d=await api("bank/link",{method:"POST",body:"{}"});await loadPlaidLink();const handler=window.Plaid.create({token:d.link_token,onSuccess:async(token,metadata)=>{
 try{const accounts=metadata.accounts||[];if(accounts.length!==1)throw Error("Please select exactly one Capella business checking account.");
 await api("bank/exchange",{method:"POST",body:JSON.stringify({public_token:token,account_id:accounts[0].id})});await bankStatus()}
 catch(e){$("bankStatus").textContent=e.message;$("bankConnect").disabled=false}finally{handler.destroy()}
 },onExit:()=>{$("bankConnect").disabled=false;handler.destroy()}});handler.open()}
 catch(e){$("bankStatus").textContent=e.message;$("bankConnect").disabled=false}
};
$("bankSync").onclick=bankTransactions;
$("bankMonth").onchange=bankTransactions;
$("bankDisconnect").onclick=async()=>{if(!confirm("Disconnect the business bank from Capella?"))return;try{await api("bank/disconnect",{method:"POST",body:"{}"});$("bankRows").innerHTML='<tr><td colspan="3">Bank disconnected.</td></tr>';$("bankIn").textContent=$("bankOut").textContent="—";await bankStatus()}catch(e){$("bankStatus").textContent=e.message}};
bankStatus();

load()})();