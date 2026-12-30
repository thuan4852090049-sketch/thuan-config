/* ChunnSuite 2-phase native caption bridge (local Quote + Groq Breaking News). */
(function () {
  var MATCH = /^https:\/\/(?:api\.locketcamera\.com|us-central1-locket-4252a\.cloudfunctions\.net)\/(?:[^?#]*\/)?generateCaption(?:\?|$)/i;
  var STORE_KEY = "chunn_caption_v2_latest";
  var TTL_MS = 90000;
  var protocol = (// Shared, dependency-free protocol used by Worker and injected Shadowrocket bridge.
// Known local shapes are rendered immediately; other native schemas go to the Worker.
function createCaptionProtocol() {
 function fail(code){var e=new Error(code);e.code=code;throw e;}
 function mode(text){
  if(typeof text!=='string'||text.length>16000)return null;
  var news=/(?:breaking[ _-]*news|news[ _-]*headline|tin nóng|news[ _-]*ticker|^headline$)/i.test(text);
  var quote=/(?:^caption:quote$|^quote$|(?:^|[_ -])quotes?(?:[_ -]|$)|quotation|trích dẫn)/i.test(text);
  return news===quote?null:news?'breaking_news':'quote';
 }
 function readFormat(d){
  var f=d.response_format||d.responseFormat;
  if(!f||typeof f!=='object'||Array.isArray(f))return null;
  var nested=f.json_schema&&typeof f.json_schema==='object'?f.json_schema:f;
  var schema=nested.schema;
  if(!schema)return null;
  if(typeof schema!=='object'||Array.isArray(schema)||JSON.stringify(schema).length>12000)fail('CAPTION_FORMAT_UNSUPPORTED');
  // Callable requests encode Swift Int64 constraints as typed protobuf objects.
  // Decode only documented wrappers in numeric schema keywords; keep input intact.
  schema=JSON.parse(JSON.stringify(schema));
  var nodes=0;
  function decode(s,depth){
   if(++nodes>256||depth>10)fail('CAPTION_FORMAT_UNSUPPORTED');
   if(!s||typeof s!=='object'||Array.isArray(s))return;
   ['minLength','maxLength','minItems','maxItems','minProperties','maxProperties','minimum','maximum','exclusiveMinimum','exclusiveMaximum','multipleOf'].forEach(function(k){
    var v=s[k];if(!v||typeof v!=='object')return;
    if(Array.isArray(v)||Object.keys(v).length!==2||!Object.prototype.hasOwnProperty.call(v,'value')||
       (v['@type']!=='type.googleapis.com/google.protobuf.Int64Value'&&v['@type']!=='type.googleapis.com/google.protobuf.UInt64Value')||
       typeof v.value!=='string'||!/^[-]?[0-9]{1,16}$/.test(v.value)||!Number.isSafeInteger(Number(v.value))||
       (v['@type'].indexOf('UInt64Value')>=0&&Number(v.value)<0))fail('CAPTION_FORMAT_UNSUPPORTED');
    s[k]=Number(v.value);
   });
   ['properties','$defs','definitions','patternProperties','dependentSchemas'].forEach(function(k){if(s[k]&&typeof s[k]==='object')Object.keys(s[k]).forEach(function(name){decode(s[k][name],depth+1);});});
   ['items','additionalProperties','contains','not','if','then','else'].forEach(function(k){if(s[k]&&typeof s[k]==='object'){if(Array.isArray(s[k]))s[k].forEach(function(x){decode(x,depth+1);});else decode(s[k],depth+1);}});
   ['allOf','oneOf','anyOf','prefixItems'].forEach(function(k){if(Array.isArray(s[k]))s[k].forEach(function(x){decode(x,depth+1);});});
  }
  decode(schema,0);
  return {name:typeof nested.name==='string'?nested.name:'',schema:schema};
 }
 function fieldKind(key){
  if(key==='category')return 'category';
  if(/^(author|author_name|attribution|source)$/i.test(key))return 'author';
  if(/^(quote|quote_text|quotation|caption|caption_text|text|headline|news_headline|title|message|content)$/i.test(key))return 'text';
  if(/^(quotes|captions|headlines)$/i.test(key))return 'list';
  return null;
 }
 function validate(s,key,depth){
  if(!s||typeof s!=='object'||depth>3)fail('CAPTION_FORMAT_UNSUPPORTED');
  var allowed=s.type==='string'?['type','description','title','minLength','maxLength','enum']:s.type==='array'?['type','description','title','items','minItems','maxItems']:['type','description','title','properties','required','additionalProperties'];
  if(Object.keys(s).some(function(k){return allowed.indexOf(k)<0;}))fail('CAPTION_FORMAT_UNSUPPORTED');
  if(s.type==='string'){
   if(fieldKind(key)==='category'){
    if(!Array.isArray(s.enum)||!s.enum.length||s.enum.length>10||s.enum.some(function(v){return typeof v!=='string'||!v.length||v.length>64;}))fail('CAPTION_FORMAT_UNSUPPORTED');
   }else if(s.enum!==undefined)fail('CAPTION_FORMAT_UNSUPPORTED');
   var min=s.minLength===undefined?0:s.minLength,max=s.maxLength===undefined?240:s.maxLength;
   if(fieldKind(key)==='category'&&s.enum.some(function(v){return v.length<min||v.length>max;}))fail('CAPTION_FORMAT_UNSUPPORTED');
   if(!fieldKind(key)||!Number.isSafeInteger(min)||!Number.isSafeInteger(max)||min<0||min>10||max<1||max<min)fail('CAPTION_FORMAT_UNSUPPORTED');return;
  }
  if(s.type==='array'){
   var amin=s.minItems===undefined?0:s.minItems,amax=s.maxItems===undefined?3:s.maxItems;
   if(fieldKind(key)!=='list'||!Number.isSafeInteger(amin)||!Number.isSafeInteger(amax)||amin<0||amin>5||amax<1||amax<amin||amax>5)fail('CAPTION_FORMAT_UNSUPPORTED');validate(s.items,key==='quotes'?'quote':key==='headlines'?'headline':'caption',depth+1);return;
  }
  if(s.type!=='object'||!s.properties||typeof s.properties!=='object'||Array.isArray(s.properties))fail('CAPTION_FORMAT_UNSUPPORTED');
  var keys=Object.keys(s.properties),required=Array.isArray(s.required)?s.required:[];
  if(!keys.length||keys.length>6||required.some(function(k){return keys.indexOf(k)<0;}))fail('CAPTION_FORMAT_UNSUPPORTED');
  keys.forEach(function(k){if(!fieldKind(k))fail('CAPTION_FORMAT_UNSUPPORTED');validate(s.properties[k],k,depth+1);});
 }
 function resolve(d){
  var candidates=[d.caption_type,d.captionType,d.type,d.caption_id,d.captionId,d.overlay_id,d.overlayId,d.caption&&d.caption.type,d.overlay&&d.overlay.type,d.overlay&&d.overlay.caption&&d.overlay.caption.type];
  var explicit=[];candidates.forEach(function(v){if(typeof v!=='string')return;v=v.replace(/^caption:/,'');if((v==='quote'||v==='breaking_news')&&explicit.indexOf(v)<0)explicit.push(v);});
  if(explicit.length>1)fail('CAPTION_TYPE_REQUIRED');
  var format=readFormat(d),type=explicit[0]||null;
  if(!type&&format){
   type=mode(format.name);
   if(!type){var props=format.schema.properties||{};var hasQuote=Object.keys(props).some(function(k){return /^(quote|quote_text|quotation|quotes)$/.test(k);});var hasNews=Object.keys(props).some(function(k){return /^(headline|news_headline|headlines)$/.test(k);});if(hasQuote!==hasNews)type=hasQuote?'quote':'breaking_news';}
  }
  if(!type)type=mode(d.prompt);
  var nativePrompt=typeof d.prompt==='string'&&d.prompt.trim()&&d.prompt.length<=8000?d.prompt:null;
  var native=false;
  if(format){
   try{validate(format.schema,'caption',0);formatCaption(new Array(241).join(String.fromCharCode(92)),format);}
   catch(e){if(!nativePrompt)throw e;native=true;}
  }
  if(!type){if(format&&nativePrompt){type='native';native=true;}else fail('CAPTION_TYPE_REQUIRED');}
  return {type:type,format:format,native:native,prompt:native?nativePrompt:null};
 }
 function formatCaption(text,format,nextQuote){
  function entryOf(v){return typeof v==='string'?{text:v,author:'ChunnSuite'}:{text:String(v&&v.text||''),author:String(v&&v.author||'ChunnSuite')};}
  var current=entryOf(text);
  if(!format)return current.text;
  var textLimit=240;
  function count(s){if(s.type==='array'){if(s.minItems>3)textLimit=100;count(s.items);}else if(s.properties)Object.keys(s.properties).forEach(function(k){count(s.properties[k]);});}
  count(format.schema);
  function render(s,key,depth,ordinal){
   if(s.type==='string'){
    var value=fieldKind(key)==='author'?current.author:fieldKind(key)==='category'?s.enum[(ordinal||0)%s.enum.length]:current.text;
    var max=Number.isSafeInteger(s.maxLength)?Math.max(1,Math.min(textLimit,s.maxLength)):textLimit;
    value=value.slice(0,max);if(value.length<Number(s.minLength||0))fail('CAPTION_FORMAT_UNSUPPORTED');return value;
   }
   if(s.type==='array'){
    var count=Math.min(5,Number.isSafeInteger(s.maxItems)?Math.max(1,s.maxItems):3),items=[];
    for(var i=0;i<count;i++){if(i&&nextQuote)current=entryOf(nextQuote());items.push(render(s.items,key==='quotes'?'quote':key==='headlines'?'headline':'caption',depth+1,i));}return items;
   }
   var out={};Object.keys(s.properties).forEach(function(k){out[k]=render(s.properties[k],k,depth+1,ordinal);});return out;
  }
  var value=JSON.stringify(render(format.schema,'caption',0));if(value.length>2048)fail('CAPTION_FORMAT_UNSUPPORTED');return value;
 }
 return {resolve:resolve,formatCaption:formatCaption};
}
)(), quotes = [{"text":"Hãy cứ khát khao, hãy cứ dại khờ.","author":"Steve Jobs","moods":["hustle","fun"]},{"text":"Trí tưởng tượng quan trọng hơn kiến thức.","author":"Albert Einstein","moods":["hustle","chill"]},{"text":"Giữa khó khăn luôn ẩn chứa cơ hội.","author":"Albert Einstein","moods":["hustle","sad"]},{"text":"Nếu bạn có thể mơ về nó, bạn có thể làm được.","author":"Walt Disney","moods":["hustle","love"]},{"text":"Hãy là chính mình; mọi người khác đều đã có chủ rồi.","author":"Oscar Wilde","moods":["fun","chill"]},{"text":"Đừng khóc vì nó đã kết thúc, hãy cười vì nó đã xảy ra.","author":"Dr. Seuss","moods":["sad","fun"]},{"text":"Để trở nên không thể thay thế, bạn phải luôn khác biệt.","author":"Coco Chanel","moods":["hustle","fun"]},{"text":"Cách tốt nhất để dự đoán tương lai là tự tạo ra nó.","author":"Peter Drucker","moods":["hustle"]},{"text":"Hành trình vạn dặm bắt đầu từ một bước chân.","author":"Lão Tử","moods":["hustle","nature"]},{"text":"Sống trong đời sống cần có một tấm lòng.","author":"Trịnh Công Sơn","moods":["love","chill"]},{"text":"Muốn ngồi ở một vị trí không ai ngồi được, phải chịu những cảm giác không ai chịu được.","author":"Sơn Tùng M-TP","moods":["hustle","night"]},{"text":"Mang tiền về cho mẹ, đừng mang ưu phiền về cho mẹ.","author":"Đen Vâu","moods":["hustle","fun","love"]},{"text":"Đừng so sánh mình với ai khác; làm thế là tự xúc phạm bản thân.","author":"Bill Gates","moods":["hustle","chill"]},{"text":"Thành công là đi từ thất bại này đến thất bại khác mà không mất nhiệt huyết.","author":"Winston Churchill","moods":["hustle"]},{"text":"Không có gì là không thể với người luôn biết cố gắng.","author":"Alexander Đại Đế","moods":["hustle"]},{"text":"Nỗi đau là điều không thể tránh, nhưng khổ đau là một lựa chọn.","author":"Haruki Murakami","moods":["sad","night"]},{"text":"Dù bạn đi chậm đến đâu, miễn là bạn đừng dừng lại.","author":"Khổng Tử","moods":["hustle","chill"]},{"text":"Hãy biến vết thương thành sự khôn ngoan.","author":"Oprah Winfrey","moods":["sad","hustle"]},{"text":"Hạnh phúc phụ thuộc vào chính chúng ta.","author":"Aristotle","moods":["chill","love"]},{"text":"Làm điều mình yêu là tự do, yêu điều mình làm là hạnh phúc.","author":"Frank Tyger","moods":["love","hustle"]},{"text":"Chậm một chút cũng được, miễn là bạn vẫn đang bước tiếp.","author":"ChunnSuite","moods":["chill","sad"]},{"text":"Một ngày bình thường cũng có những điều đáng nhớ.","author":"ChunnSuite","moods":["chill","fun"]},{"text":"Bạn không cần rực rỡ mỗi ngày để xứng đáng được yêu thương.","author":"ChunnSuite","moods":["love","sad"]},{"text":"Giữ lại những khoảnh khắc nhỏ, vì chúng làm nên cuộc sống.","author":"ChunnSuite","moods":["chill","nature"]},{"text":"Có những ngày, bình yên chính là thành tựu lớn nhất.","author":"ChunnSuite","moods":["chill","nature","night"]},{"text":"Đừng quên dành một chút dịu dàng cho chính mình.","author":"ChunnSuite","moods":["chill","love","night"]},{"text":"Chúng ta lớn lên từ những điều rất đỗi bình thường.","author":"ChunnSuite","moods":["chill","sad"]},{"text":"Hôm nay chưa trọn vẹn, ngày mai vẫn còn một cơ hội.","author":"ChunnSuite","moods":["sad","night","hustle"]},{"text":"Điều đáng quý đôi khi chỉ là có người cùng mình đi qua một ngày.","author":"ChunnSuite","moods":["love","chill"]},{"text":"Hạnh phúc có thể bắt đầu từ một điều nhỏ ngay trước mắt.","author":"ChunnSuite","moods":["love","chill","fun"]},{"text":"Đom đóm nhỏ vẫn tự thắp sáng bầu trời đêm của riêng mình.","author":"Jack - J97","moods":["night","sad","love"]},{"text":"Có những nỗi nhớ không cần gọi tên, chỉ cần gió thổi là lại ùa về.","author":"Jack - J97","moods":["sad","night","nature"]},{"text":"Hồng trần trên đôi cánh tay, họa đời em trong phút giây.","author":"Jack - J97","moods":["love","night"]},{"text":"Hãy cứ sống hết mình với đam mê, rồi thành công sẽ tự tìm đến bạn.","author":"Sơn Tùng M-TP","moods":["hustle","fun"]},{"text":"Có chắc yêu là đây, hay chỉ là cơn gió thoáng qua.","author":"Sơn Tùng M-TP","moods":["love","sad"]},{"text":"Việc gì cũng có cái giá của nó, quan trọng là bạn có dám bước tiếp không.","author":"Đen Vâu","moods":["hustle","night"]},{"text":"Đi qua bao nhiêu giông bão mới thấy bình yên quý giá nhường nào.","author":"Đen Vâu","moods":["chill","sad","nature"]},{"text":"Cứ vui lên đi vì cuộc đời cho phép.","author":"HIEUTHUHAI","moods":["fun","chill"]},{"text":"Lạ lùng thay, có những người chỉ gặp một lần mà nhớ cả thanh xuân.","author":"Vũ.","moods":["love","sad","night"]},{"text":"Đừng tuyệt vọng, tôi ơi đừng tuyệt vọng.","author":"Trịnh Công Sơn","moods":["sad","night"]},{"text":"Ngày qua ngày, ta vẫn đi tìm một chút bình yên giữa phố đông.","author":"Trịnh Công Sơn","moods":["chill","night","sad"]},{"text":"Thanh xuân giống như một cơn mưa rào, dù ướt vẫn muốn đắm mình thêm lần nữa.","author":"Nguyễn Nhật Ánh","moods":["love","sad","nature"]},{"text":"Có những ngày chẳng muốn làm gì, chỉ muốn ngồi yên nhìn mây trôi.","author":"Nguyễn Nhật Ánh","moods":["chill","nature"]},{"text":"Dữ dội và dịu êm, ồn ào và lặng lẽ.","author":"Xuân Quỳnh","moods":["love","nature"]},{"text":"Chỉ có thuyền mới hiểu biển mênh mông nhường nào.","author":"Xuân Quỳnh","moods":["love","nature","sad"]},{"text":"Yêu, là chết ở trong lòng một ít.","author":"Xuân Diệu","moods":["love","sad"]},{"text":"Mau đi thôi! Mùa chưa ngả chiều hôm.","author":"Xuân Diệu","moods":["nature","fun"]},{"text":"Thuyền ai đậu bến sông trăng đó, có chở trăng về kịp tối nay.","author":"Hàn Mặc Tử","moods":["night","nature","sad"]},{"text":"Người ta chỉ nhìn thấy rõ bằng trái tim; điều cốt lõi vô hình trong mắt thường.","author":"Antoine de Saint-Exupéry","moods":["love","chill"]},{"text":"Đừng bao giờ để nỗi sợ thua cuộc ngăn bạn bước vào cuộc chơi.","author":"Taylor Swift","moods":["hustle","fun"]},{"text":"Dù chuyện gì xảy ra, hãy cứ giữ trái tim ấm áp và tiếp tục tiến lên.","author":"Taylor Swift","moods":["love","chill"]},{"text":"Tài năng mà không chăm chỉ thì chẳng là gì cả.","author":"Cristiano Ronaldo","moods":["hustle","fun"]},{"text":"Bạn phải chiến đấu để chạm tới giấc mơ của mình.","author":"Lionel Messi","moods":["hustle"]},{"text":"Trong cuộc sống, điều quan trọng nhất là không ngừng đặt câu hỏi.","author":"Albert Einstein","moods":["hustle","chill"]},{"text":"Thời gian của bạn có hạn, đừng lãng phí nó để sống cuộc đời của người khác.","author":"Steve Jobs","moods":["hustle","night"]},{"text":"Đừng hạ thấp tiêu chuẩn của bản thân chỉ vì người khác không với tới.","author":"Coco Chanel","moods":["hustle","fun"]}];
  var finished = false, timer = null;

  function finish(value) {
    if (finished) return;
    finished = true;
    if (timer) clearTimeout(timer);
    $done(value);
  }
  function read(key) { try { return typeof $persistentStore !== "undefined" ? ($persistentStore.read(key) || "") : ""; } catch (e) { return ""; } }
  function write(key, value) { try { return typeof $persistentStore !== "undefined" ? $persistentStore.write(String(value), key) : false; } catch (e) { return false; } }
  function notifyError(status, code) {
    var known = ["CAPTION_TYPE_REQUIRED","CAPTION_FORMAT_UNSUPPORTED","CAPTION_DISABLED","CAPTION_PROVIDER_SETUP","CAPTION_PROVIDER_LIMIT","CAPTION_PROVIDER_QUOTA","CAPTION_PENDING","CAPTION_EXPIRED","CAPTION_ACCESS_REQUIRED","PHOTOBOOTH_UNLOCK_REQUIRED","CAPTION_DAILY_LIMIT","CAPTION_GLOBAL_LIMIT","CAPTION_TIMEOUT","CAPTION_UNAVAILABLE","CAPTION_NETWORK","CAPTION_TOO_LARGE"];
    var safeCode = known.indexOf(code) >= 0 ? code : "CAPTION_BACKEND_ERROR";
    try { if (typeof console !== "undefined") console.log("[ChunnCaption 2.3.32] HTTP " + status + " " + safeCode); } catch (e) {}
    try {
      if (typeof $notification !== "undefined" && typeof $notification.post === "function") {
        if (Number(status) === 403 && safeCode === "PHOTOBOOTH_UNLOCK_REQUIRED") {
          $notification.post(
            "Mở khóa gói 3.000đ (1 lần vĩnh viễn)",
            "",
            "Caption Tin Nóng AI dùng chung gói 3.000đ cùng Photobooth & Khung Động (miễn phí khi mua AI từ 20k). Trích dẫn vẫn miễn phí!",
            { url: "https://locket.chunn.app/#install" }
          );
          return;
        }
        $notification.post("ChunnSuite · Caption chưa chạy", "HTTP " + status + " · " + safeCode, "Thử lại sau hoặc gửi mã lỗi này để kiểm tra.");
      }
    } catch (e) {}
  }

  try {
    if (typeof $request === "undefined" || !$request || !MATCH.test($request.url || "")) {
      return finish({});
    }
    var responsePhase = typeof $response !== "undefined" && $response !== null;
    if (responsePhase) {
      var rawSaved = read(STORE_KEY);
      if (!rawSaved) return finish({});
      var saved = null;
      try { saved = JSON.parse(rawSaved); } catch (e) { saved = null; }
      var now = Date.now();
      if (saved && !saved.consumed && typeof saved.body === "string" && now - Number(saved.ts || 0) < TTL_MS && now >= Number(saved.ts || 0)) {
        saved.consumed = true;
        write(STORE_KEY, JSON.stringify(saved));
        return finish({
          status: 200,
          headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
          body: saved.body
        });
      }
      return finish({});
    }

    if (String($request.method || "POST").toUpperCase() !== "POST") return finish({});
    write(STORE_KEY, "");
    var rawBody = $request.body;
    if (typeof rawBody !== "string" || !rawBody || rawBody.length > 2900000) {
      notifyError(413, "CAPTION_TOO_LARGE");
      return finish({});
    }

    if (protocol && typeof protocol.resolve === "function" && Array.isArray(quotes) && quotes.length) {
      try {
        var parsedBody = JSON.parse(rawBody);
        var d = parsedBody && parsedBody.data && typeof parsedBody.data === "object" ? parsedBody.data : parsedBody;
        var selection = protocol.resolve(d || {});
        if (selection && selection.type === "quote" && !selection.native) {
          var index = Number(read("chunn_caption_quote_index_v1") || 0) || 0;
          var nextQuote = function () { return quotes[(index++ >>> 0) % quotes.length]; };
          var caption = protocol.formatCaption(nextQuote(), selection.format, nextQuote);
          write("chunn_caption_quote_index_v1", String(index));
          var parsedCap = null;
          if (typeof caption === "string" && caption.trim().charAt(0) === "{") {
            try {
              var maybeObj = JSON.parse(caption);
              if (maybeObj && typeof maybeObj === "object" && !Array.isArray(maybeObj)) parsedCap = maybeObj;
            } catch (e) {}
          }
          var baseObj = { caption: caption, text: caption, content: caption, response: caption };
          if (parsedCap) {
            Object.keys(parsedCap).forEach(function (k) { baseObj[k] = parsedCap[k]; });
          }
          var resultObj = { status: 200, data: baseObj };
          Object.keys(baseObj).forEach(function (k) { resultObj[k] = baseObj[k]; });
          write(STORE_KEY, JSON.stringify({
            ts: Date.now(),
            body: JSON.stringify({ result: resultObj, chunn_caption: { kind: "quote", source: "local_quote_pool", ai: false } }),
            consumed: false
          }));
          try { if (typeof console !== "undefined") console.log("[ChunnCaption 2.3.32] Local quote staged"); } catch (e) {}
          return finish({});
        }
      } catch (e) {}
    }

    var base = "https://chunn-suite.leo-vance-lab4.workers.dev";
    if (!base || base.indexOf("__CHUNN_") === 0) {
      notifyError(503, "CAPTION_UNAVAILABLE");
      return finish({});
    }
    if (typeof $httpClient === "undefined" || typeof $httpClient.post !== "function") {
      notifyError(503, "CAPTION_UNAVAILABLE");
      return finish({});
    }

    var headers = { "Content-Type": "application/json", "Accept": "application/json" };
    var nativeHeaders = $request.headers || {};
    Object.keys(nativeHeaders).forEach(function (k) {
      if (k.toLowerCase() === "authorization") headers.Authorization = String(nativeHeaders[k]);
    });

    timer = setTimeout(function () {
      write(STORE_KEY, "");
      notifyError(504, "CAPTION_TIMEOUT");
      finish({});
    }, 30000);

    $httpClient.post({
      url: base.replace(/\/+$/, "") + "/generateCaption",
      method: "POST",
      headers: headers,
      body: rawBody,
      timeout: 28
    }, function (err, res, raw) {
      if (finished) return;
      if (err || !res) {
        write(STORE_KEY, "");
        notifyError(502, "CAPTION_NETWORK");
        return finish({});
      }
      var status = Number(res.status || res.statusCode || 0), data = null;
      try { data = JSON.parse(String(raw || "")); } catch (e) { data = null; }
      if (!data || typeof data !== "object") {
        write(STORE_KEY, "");
        notifyError(502, "CAPTION_BACKEND_ERROR");
        return finish({});
      }
      if (status !== 200) {
        write(STORE_KEY, "");
        notifyError(status >= 400 && status < 600 ? status : 502, data.code);
        return finish({});
      }
      if (!data.result || typeof data.result.caption !== "string" || !data.result.caption.trim() || data.result.caption.length > 4096) {
        write(STORE_KEY, "");
        notifyError(502, "CAPTION_BACKEND_ERROR");
        return finish({});
      }
      if (data.result.status === undefined) data.result.status = 200;
      write(STORE_KEY, JSON.stringify({ ts: Date.now(), body: JSON.stringify(data), consumed: false }));
      try { if (typeof console !== "undefined") console.log("[ChunnCaption 2.3.32] HTTP 200 staged"); } catch (e) {}
      finish({});
    });
  } catch (e) {
    write(STORE_KEY, "");
    notifyError(502, "CAPTION_BACKEND_ERROR");
    finish({});
  }
})();
