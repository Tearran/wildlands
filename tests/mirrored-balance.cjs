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
  w.eval("G.phase = 'DRAW'; G.drawsLeft = cfg.turn1Draw; G.usedDisturbThisTurn = false;");
  return { dom, w, timers };
}

function snap(w) {
  return w.eval(`({
    phase:G.phase, turn:G.turn, winner:G.winner, turns:G.turnsTaken,
    round:G.round, breaks:G.breaks, overwrites:G.overwrites,
    refreshes:G.refreshes, locked:[G.locked[0].length,G.locked[1].length]
  })`);
}

// The policy is identical for both seats. Seat 1 is temporarily mirrored into
// the game's player-0 action interface; no game rules or game code are changed.
function swapSeats(w) {
  w.eval(`[G.hands[0],G.hands[1]]=[G.hands[1],G.hands[0]];
    [G.active[0],G.active[1]]=[G.active[1],G.active[0]];
    [G.locked[0],G.locked[1]]=[G.locked[1],G.locked[0]];
    [G.reserve[0],G.reserve[1]]=[G.reserve[1],G.reserve[0]];`);
}

function playSameAgent(w, actualPlayer) {
  if (actualPlayer === 1) swapSeats(w);
  w.eval(`
    G.turn = 0; G.phase = "DRAW"; G.drawsLeft = cfg.turn1Draw;
    G.usedDisturbThisTurn = false; clearSelection();
    (function () {
      const hand=G.hands[0], own=G.active[0], opp=G.active[1];
      playerDrawDeck(2);
      if (G.phase === "OVER") return;
      let played=false;
      const eco=hand.filter(isEco), wilds=hand.filter(isJoker), reserveWild=G.reserve[0];

      // 1. Complete a valid ecosystem immediately if possible.
      for (const c of eco) {
        for (const idx of validSlotsForCard(c,cfg.setRule)) {
          if (isBoardComplete(simulateSlotPlay(own,idx,c),cfg.setRule)) {
            G.selSource="hand"; G.selectedId=c.id; playerPlaceInSlot(idx); played=true; break;
          }
        }
        if (played || G.phase==="OVER") break;
      }
      if (!played && G.phase!=="OVER") {
        const wild=wilds[0]||reserveWild;
        if (wild) for (const idx of [0,1,2]) {
          if (isBoardComplete(simulateSlotPlay(own,idx,wild),cfg.setRule)) {
            G.selSource=wilds.length?"hand":"reserve"; G.selectedId=wild.id;
            playerPlaceInSlot(idx); played=true; break;
          }
        }
      }

      // 2. Disrupt a developed opposing board when it threatens completion.
      if (!played && G.phase!=="OVER") {
        const filled=[0,1,2].filter(i=>opp[i]!==null);
        if (boardScore(opp,cfg.setRule)>=15 || filled.length>=2) {
          const storm=hand.find(c=>isDisturbance(c)&&opp.some(t=>t&&canDisruptTarget(c,t,cfg.dRule)));
          if (storm) {
            const idx=opp.findIndex(t=>t&&canDisruptTarget(storm,t,cfg.dRule));
            G.selSource="hand"; G.selectedId=storm.id; playerDisruptTarget(idx);
            played=G.phase!=="PLAY";
          }
        }
      }

      // 3. Otherwise make the legal ecological play with the greatest board-score gain.
      if (!played && G.phase!=="OVER") {
        const current=boardScore(own,cfg.setRule); let best=null,bestGain=0;
        for (const c of hand.filter(isEco)) for (const idx of validSlotsForCard(c,cfg.setRule)) {
          const next=simulateSlotPlay(own,idx,c);
          let gain=boardScore(next,cfg.setRule)-current;
          if (own[idx]===null) gain+=2;
          if (gain>bestGain) {bestGain=gain;best={c,idx};}
        }
        if (best) {
          G.selSource="hand"; G.selectedId=best.c.id; playerPlaceInSlot(best.idx); played=true;
        }
      }

      // 4. Refresh an unhelpful disturbance for two new cards; otherwise pass.
      if (!played && G.phase!=="OVER") {
        const storm=hand.find(isDisturbance);
        if (storm) {G.selSource="hand";G.selectedId=storm.id;playerRefreshSelected();played=true;}
      }
      if (!played && G.phase!=="OVER") playerPassPlay();

      // Enforce the game's actual hand-limit discard step.
      while (G.phase==="DISCARD" && hand.length>cfg.handLimit) {
        const value=c=>{
          if(isJoker(c)) return 300;
          if(isDisturbance(c)) return opp.some(t=>t&&canDisruptTarget(c,t,cfg.dRule))?28:10;
          let v=0;
          for(const idx of validSlotsForCard(c,cfg.setRule))
            v=Math.max(v,boardScore(simulateSlotPlay(own,idx,c),cfg.setRule)-boardScore(own,cfg.setRule));
          return v;
        };
        const drop=hand.reduce((worst,c)=>value(c)<value(worst)?c:worst,hand[0]);
        playerClickCard(drop,false);
      }
    })();
  `);
  if (actualPlayer === 1) swapSeats(w);
  const s=snap(w);
  // The game's player-action interface reports the acting side as internal seat 0.
  // Translate a terminal win back to the real seat after restoring the seat arrays.
  if (actualPlayer === 1 && s.phase === "OVER" && s.winner === 0) {
    w.eval("G.winner = 1;");
  }
  if (s.phase!=="OVER") w.eval(`G.turn=${1-actualPlayer}; G.phase="DRAW"; G.drawsLeft=cfg.turn1Draw; G.usedDisturbThisTurn=false; clearSelection();`);
}

function countCards(w) {
  return w.eval(`(() => {
    const all=[...G.deck,...G.hands[0],...G.hands[1],...G.discards.flat(),
      ...G.spentStorms,...G.active.flat().filter(Boolean),...G.locked.flat(2),...G.reserve.filter(Boolean)];
    return {count:all.length,ids:all.map(c=>c.id)};
  })()`);
}

function runOne(seed, firstPlayer) {
  const {dom,w}=makeGame(seed,firstPlayer);
  try {
    let safety=0;
    while(safety++<30000) {
      const s=snap(w);
      if(s.phase==="OVER") break;
      playSameAgent(w,s.turn);
      if(snap(w).turns>600) break;
    }
    const s=snap(w), cards=countCards(w);
    if(cards.count!==54 || new Set(cards.ids).size!==54)
      throw new Error(`Card conservation failed: ${cards.count} cards, ${new Set(cards.ids).size} unique IDs.`);
    return {seed,firstPlayer,winner:s.winner===0?"Seat 1":s.winner===1?"Seat 2":"No result",
      completed:s.phase==="OVER",turns:s.turns,rounds:s.round,
      seat1Sets:s.locked[0],seat2Sets:s.locked[1],
      disruptions:s.breaks,overwrites:s.overwrites,refreshes:s.refreshes};
  } finally {dom.window.close();}
}

const total=Number(process.env.GAMES||1000);
if(!Number.isInteger(total)||total<1||total>10000) throw new Error("GAMES must be 1..10000.");
const games=[];
for(let i=0;i<total;i++) games.push(runOne(20261220+Math.floor(i/2),i%2));
const done=games.filter(g=>g.completed);
const seat1=done.filter(g=>g.winner==="Seat 1").length;
const seat2=done.filter(g=>g.winner==="Seat 2").length;
const turns=done.map(g=>g.turns).sort((a,b)=>a-b);
const mean=a=>a.length?a.reduce((x,y)=>x+y,0)/a.length:null;
const median=a=>a.length?(a.length%2?a[(a.length-1)/2]:(a[a.length/2-1]+a[a.length/2])/2):null;
const byStarter=starter=> {
  const a=done.filter(g=>g.firstPlayer===starter);
  const seat1Wins=a.filter(g=>g.winner==="Seat 1").length;
  const seat2Wins=a.filter(g=>g.winner==="Seat 2").length;
  const starterWins=starter===0?seat1Wins:seat2Wins;
  return {games:a.length,seat1Wins,seat2Wins,starterWins,starterWinRate:a.length?starterWins/a.length:null};
};
const report={
  generatedAt:new Date().toISOString(),gamesRequested:total,gamesCompleted:done.length,
  incomplete:total-done.length,seat1Wins:seat1,seat2Wins:seat2,
  seat1WinRate:done.length?seat1/done.length:null,
  seat2WinRate:done.length?seat2/done.length:null,
  firstPlayerWins:done.filter(g=>(g.firstPlayer===0&&g.winner==="Seat 1")||(g.firstPlayer===1&&g.winner==="Seat 2")).length,
  firstPlayerWinRate:done.length?done.filter(g=>(g.firstPlayer===0&&g.winner==="Seat 1")||(g.firstPlayer===1&&g.winner==="Seat 2")).length/done.length:null,
  seat1Starts:byStarter(0),seat2Starts:byStarter(1),
  averageTurns:mean(turns),medianTurns:median(turns),
  minTurns:turns.length?turns[0]:null,maxTurns:turns.length?turns[turns.length-1]:null,
  averageDisruptions:mean(done.map(g=>g.disruptions)),
  averageOverwrites:mean(done.map(g=>g.overwrites)),
  averageRefreshes:mean(done.map(g=>g.refreshes)),
  methodology:"Matched self-play games using the same deterministic heuristic for both seats. The actual game.html rules/actions are used through the player-0 action interface, mirrored for seat 2. Default rules; direct discard-pile play is not used. Each seed is played twice, once with each starting seat, using the same shuffled deck order.",
  games
};
fs.mkdirSync(path.join(__dirname,"..","test-results"),{recursive:true});
fs.writeFileSync(path.join(__dirname,"..","test-results","mirrored-seat-report.json"),JSON.stringify(report,null,2)+"\n");
console.log(JSON.stringify({...report,games:undefined},null,2));
if(done.length!==total) process.exitCode=1;
