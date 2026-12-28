let timer,remaining,start,closing=false;
function dismiss(){
  if(closing)return;
  closing=true;
  clearTimeout(timer);
  document.body.classList.add('out');
  // The surface stylesheet also turns off the transition for reduced motion.
  const fadeSeconds=parseFloat(getComputedStyle(document.body).transitionDuration);
  setTimeout(()=>desktop.notification('dismiss'),fadeSeconds*1000);
}
function arm(){
  start=performance.now();
  timer=setTimeout(dismiss,remaining);
}
desktop.render(({title,body,dark,duration,pauseOnHover=true,canOpen=true})=>{
  remaining=duration;
  document.documentElement.classList.toggle('dark',dark);
  document.querySelector('strong').textContent=title;
  document.querySelector('small').textContent=body;
  document.getElementById('open').onclick=()=>desktop.notification(canOpen?'open':'dismiss');
  document.getElementById('dismiss').onclick=dismiss;
  if(pauseOnHover){
    document.body.onmouseenter=()=>{if(timer){clearTimeout(timer);remaining-=performance.now()-start;timer=null}};
    document.body.onmouseleave=()=>{if(!closing&&!timer)arm()};
  }
  arm();
});
