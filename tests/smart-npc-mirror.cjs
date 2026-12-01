const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const HTML = fs.readFileSync(path.join(__dirname, "..", "game.html"), "utf8");

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state += 0x6D2B79F5;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeGame(seed, firstPlayer) {
  const timers = [];
  const dom = new JSDOM(HTML, {
    runScripts: "dangerously",
    pretendToBeVisual: true,
    beforeParse(window) {
      window.setTimeout = fn => { timers.push(fn); return timers.length; };
      window.clearTimeout = () => {};
      window.Math.random = seededRandom(seed);
    }
  });
  const w = dom.window;
  w.eval(`cfg.firstPlayer = ${firstPlayer}; cfg.npcLevel = "smart"; cfg.centerMode = "1disc"; cfg.setRule = "wildlands_pm1"; cfg.dRule = "any"; cfg.jokerMode = "symmetric"; cfg.winMode = "2_lock"; cfg.handLimit = 3; cfg.turn1Draw = 2; startNewGame();`);
  w.eval("render = () => {}; inspectCard = () => {}; setNpcStatus = () => {};");
  timers.length = 0;
  w.eval(`G.turn=${firstPlayer}; G.phase=${firstPlayer===1?"NPC":"DRAW"}; G.drawsLeft=cfg.turn1Draw; G.usedDisturbThisTurn=false;`);
  return {dom,w,timers};
}

function snapshot(w) {
  return w.eval(`({
    phase:G.phase,turn:G.turn,winner:G.winner,turns:G.turnsTaken,round:G.round,
    breaks:G.breaks,overwrites:G.overwrites,refreshes:G.refreshes,
    discardPlays:G.discardPlays,locked:[G.locked[0].length,G.locked[1].length]
  })`);
}

function swapSeats(w) {
  w.eval(`[G.hands[0],G.hands[1]]=[G.hands[1],G.hands[0]];
    [G.active[0],G.active[1]]=[G.active[1],G.active[0]];
    [G.locked[0],G.locked[1]]=[G.locked[1],G.locked[0]];
    [G.reserve[0],G.reserve[1]]=[G.reserve[1],G.reserve[0]];`);
}

// Run the actual built-in Smart NPC policy for whichever real seat is active.
// Seat 0 is mirrored through the existing NPC seat-1 interface, then restored.
function playSmartNpcTurn(w,timers,actualPlayer) {
  if(actualPlayer===0) swapSeats(w);
  w.eval('G.turn=1; G.phase="NPC"; G.usedDisturbThisTurn=false; runNpcTurn();');
  let guard=0;
  while(guard++<100 && snapshot(w).phase!=="OVER") {
    const s=snapshot(w);
    if(s.phase==="DRAW" && s.turn===0) break;
    if(!timers.length) throw new Error(`NPC turn stalled at phase=${s.phase}, turn=${s.turn}`);
    timers.shift()();
  }
  if(actualPlayer===0) {
    swapSeats(w);
    const s=snapshot(w);
    if(s.phase==="OVER" && s.winner===1) w.eval("G.winner=0;");
  }
  const s=snapshot(w);
  if(s.phase!=="OVER") {
    w.eval(`G.turn=${1-actualPlayer}; G.phase="DRAW"; G.drawsLeft=2; G.usedDisturbThisTurn=false;`);
  }
}

function countCards(w) {
  return w.eval(`(() => {
    const all=[...G.deck,...G.hands[0],...G.hands[1],...G.discards.flat(),
      ...G.spentStorms,...G.active.flat().filter(Boolean),...G.locked.flat(2),...G.reserve.filter(Boolean)];
    return {count:all.length,ids:all.map(c=>c.id)};
  })()`);
}

function runOne(seed,firstPlayer) {
  const {dom,w,timers}=makeGame(seed,firstPlayer);
  try {
    let guard=0;
    while(guard++<30000) {
      const s=snapshot(w);
      if(s.phase==="OVER") break;
      playSmartNpcTurn(w,timers,s.turn);
      if(snapshot(w).turns>600) break;
    }
    const s=snapshot(w),cards=countCards(w);
    if(cards.count!==54||new Set(cards.ids).size!==54)
      throw new Error(`Card conservation failed: ${cards.count} cards, ${new Set(cards.ids).size} unique IDs.`);
    return {seed,firstPlayer,winner:s.winner===0?"Seat 1":s.winner===1?"Seat 2":"No result",
      completed:s.phase==="OVER",turns:s.turns,rounds:s.round,seat1Sets:s.locked[0],seat2Sets:s.locked[1],
      disruptions:s.breaks,overwrites:s.overwrites,refreshes:s.refreshes,discardPlays:s.discardPlays};
  } finally {dom.window.close();}
}

const total=Number(process.env.GAMES||1000);
if(!Number.isInteger(total)||total<1||total>10000||total%2!==0) throw new Error("GAMES must be an even integer from 2 to 10000.");
const games=[];
for(let i=0;i<total;i++) games.push(runOne(20261301+Math.floor(i/2),i%2));
const done=games.filter(g=>g.completed);
const seat1=done.filter(g=>g.winner==="Seat 1").length;
const seat2=done.filter(g=>g.winner==="Seat 2").length;
const turns=done.map(g=>g.turns).sort((a,b)=>a-b);
const mean=a=>a.length?a.reduce((x,y)=>x+y,0)/a.length:null;
const median=a=>a.length?(a.length%2?a[(a.length-1)/2]:(a[a.length/2-1]+a[a.length/2])/2):null;
const byStarter=starter=>{
  const a=done.filter(g=>g.firstPlayer===starter);
  const starterWins=a.filter(g=>g.winner===(starter===0?"Seat 1":"Seat 2")).length;
  return {games:a.length,seat1Wins:a.filter(g=>g.winner==="Seat 1").length,
    seat2Wins:a.filter(g=>g.winner==="Seat 2").length,starterWins,
    starterWinRate:a.length?starterWins/a.length:null};
};
const starterWins=done.filter(g=>g.winner===(g.firstPlayer===0?"Seat 1":"Seat 2")).length;
const report={
  generatedAt:new Date().toISOString(),gamesRequested:total,gamesCompleted:done.length,incomplete:total-done.length,
  seat1Wins:seat1,seat2Wins:seat2,seat1WinRate:done.length?seat1/done.length:null,
  seat2WinRate:done.length?seat2/done.length:null,firstPlayerWins:starterWins,
  firstPlayerWinRate:done.length?starterWins/done.length:null,
  seat1Starts:byStarter(0),seat2Starts:byStarter(1),
  averageTurns:mean(turns),medianTurns:median(turns),minTurns:turns.length?turns[0]:null,maxTurns:turns.length?turns[turns.length-1]:null,
  averageDisruptions:mean(done.map(g=>g.disruptions)),averageOverwrites:mean(done.map(g=>g.overwrites)),
  averageRefreshes:mean(done.map(g=>g.refreshes)),averageDirectDiscardPlays:mean(done.map(g=>g.discardPlays)),
  methodology:"Both seats use the game's actual built-in Smart NPC policy. Seat 0 is temporarily mirrored through the existing NPC seat-1 interface. Default 1-discard rules; direct discard-pile play is unavailable in this mode and is not used. Each seed is played twice with identical shuffled deck order and opposite starting seats.",
  games
};
fs.mkdirSync(path.join(__dirname,"..","test-results"),{recursive:true});
fs.writeFileSync(path.join(__dirname,"..","test-results","smart-npc-mirror-report.json"),JSON.stringify(report,null,2)+"\n");
console.log(JSON.stringify({...report,games:undefined},null,2));
if(done.length!==total) process.exitCode=1;
