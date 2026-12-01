const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const GAME_FILE = path.join(__dirname, "..", "game.html");
const HTML = fs.readFileSync(GAME_FILE, "utf8");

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
      window.setTimeout = (fn) => { timers.push(fn); return timers.length; };
      window.clearTimeout = () => {};
      window.Math.random = seededRandom(seed);
    }
  });
  const w = dom.window;
  w.eval(`cfg.firstPlayer = ${firstPlayer}; cfg.npcLevel = "smart"; cfg.centerMode = "1disc"; cfg.setRule = "wildlands_pm1"; cfg.dRule = "any"; cfg.jokerMode = "symmetric"; cfg.winMode = "2_lock"; cfg.handLimit = 3; cfg.turn1Draw = 2; startNewGame();`);
  // Rendering is presentation only; suppress it in headless batch tests to keep 100 games fast.
  w.eval("render = () => {}; inspectCard = () => {}; setNpcStatus = () => {};");
  return { dom, w, timers };
}

function snapshot(w) {
  return w.eval(`({
    phase: G.phase, turn: G.turn, winner: G.winner, turnsTaken: G.turnsTaken,
    round: G.round, breaks: G.breaks, overwrites: G.overwrites,
    refreshes: G.refreshes, discardPlays: G.discardPlays,
    locked: [G.locked[0].length, G.locked[1].length],
    hands: [G.hands[0].length, G.hands[1].length]
  })`);
}

function playPlayer0(w) {
  // A transparent, deterministic heuristic opponent used only by this test.
  // It follows the game's public rules and uses the same board-scoring helpers.
  w.eval(`
    (function () {
      const hand = G.hands[0], own = G.active[0], opp = G.active[1];
      if (G.phase !== "DRAW" || G.turn !== 0) throw new Error("Player agent called outside its draw phase.");

      // Draw 2 from the deck, matching the default draw rule.
      playerDrawDeck(2);
      if (G.phase === "OVER") return;

      let played = false;
      const eco = hand.filter(isEco);
      const wilds = hand.filter(isJoker);
      const reserveWild = G.reserve[0];

      // Priority 1: take an immediate set completion whenever available.
      for (const c of eco) {
        for (const idx of validSlotsForCard(c, cfg.setRule)) {
          if (isBoardComplete(simulateSlotPlay(own, idx, c), cfg.setRule)) {
            G.selSource = "hand"; G.selectedId = c.id;
            playerPlaceInSlot(idx); played = true; break;
          }
        }
        if (played || G.phase === "OVER") break;
      }
      if (!played && G.phase !== "OVER") {
        const wild = wilds[0] || reserveWild;
        if (wild) {
          for (const idx of [0, 1, 2]) {
            if (isBoardComplete(simulateSlotPlay(own, idx, wild), cfg.setRule)) {
              if (wilds.length) { G.selSource = "hand"; G.selectedId = wild.id; }
              else { G.selSource = "reserve"; G.selectedId = wild.id; }
              playerPlaceInSlot(idx); played = true; break;
            }
          }
        }
      }

      // Priority 2: interrupt a developed opposing board if a legal storm is available.
      if (!played && G.phase !== "OVER") {
        const filled = [0,1,2].filter(i => opp[i] !== null);
        const threat = boardScore(opp, cfg.setRule) >= 15 || filled.length >= 2;
        if (threat) {
          const storm = hand.find(c => isDisturbance(c) && opp.some(t => t && canDisruptTarget(c, t, cfg.dRule)));
          if (storm) {
            const idx = opp.findIndex(t => t && canDisruptTarget(storm, t, cfg.dRule));
            G.selSource = "hand"; G.selectedId = storm.id;
            playerDisruptTarget(idx); played = G.phase !== "PLAY";
          }
        }
      }

      // Priority 3: make the legal play with the largest board-score gain.
      if (!played && G.phase !== "OVER") {
        const current = boardScore(own, cfg.setRule);
        let best = null, bestGain = 0;
        for (const c of hand.filter(isEco)) {
          for (const idx of validSlotsForCard(c, cfg.setRule)) {
            const next = simulateSlotPlay(own, idx, c);
            let gain = boardScore(next, cfg.setRule) - current;
            if (own[idx] === null) gain += 2;
            if (gain > bestGain) { bestGain = gain; best = { c, idx }; }
          }
        }
        if (best) {
          G.selSource = "hand"; G.selectedId = best.c.id;
          playerPlaceInSlot(best.idx); played = true;
        }
      }

      // Priority 4: cycle a storm for two fresh cards if no useful build/disruption exists.
      if (!played && G.phase !== "OVER") {
        const storm = hand.find(isDisturbance);
        if (storm) {
          G.selSource = "hand"; G.selectedId = storm.id;
          playerRefreshSelected(); played = true;
        }
      }
      if (!played && G.phase !== "OVER") playerPassPlay();

      // Apply the game's normal hand-limit discard step.
      while (G.phase === "DISCARD" && hand.length > cfg.handLimit) {
        const keepValue = c => {
          if (isJoker(c)) return 300;
          if (isDisturbance(c)) return opp.some(t => t && canDisruptTarget(c, t, cfg.dRule)) ? 28 : 10;
          let value = 0;
          for (const idx of validSlotsForCard(c, cfg.setRule)) {
            const next = simulateSlotPlay(own, idx, c);
            value = Math.max(value, boardScore(next, cfg.setRule) - boardScore(own, cfg.setRule));
          }
          return value;
        };
        const drop = hand.reduce((worst, c) => keepValue(c) < keepValue(worst) ? c : worst, hand[0]);
        playerClickCard(drop, false);
      }
    })();
  `);
}

function countCards(w) {
  return w.eval(`(() => {
    const all = [...G.deck, ...G.hands[0], ...G.hands[1], ...G.discards.flat(),
      ...G.spentStorms, ...G.active.flat().filter(Boolean),
      ...G.locked.flat(2), ...G.reserve.filter(Boolean)];
    return { count: all.length, ids: all.map(c => c.id) };
  })()`);
}

function runOne(seed, firstPlayer) {
  const { dom, w, timers } = makeGame(seed, firstPlayer);
  const maxTurns = 600;
  let safety = 0;
  try {
    while (safety++ < 30000) {
      let s = snapshot(w);
      if (s.phase === "OVER") break;

      if (s.phase === "DRAW" && s.turn === 0) {
        playPlayer0(w);
      } else if (timers.length) {
        timers.shift()();
      } else {
        throw new Error(`Stalled game: phase=${s.phase}, turn=${s.turn}`);
      }

      s = snapshot(w);
      if (s.turnsTaken > maxTurns) break;
    }
    const s = snapshot(w);
    const cards = countCards(w);
    if (cards.count !== 54 || new Set(cards.ids).size !== 54) {
      throw new Error(`Card conservation failed: ${cards.count} cards / ${new Set(cards.ids).size} unique IDs (expected 54).`);
    }
    return {
      seed, firstPlayer: firstPlayer === 0 ? "Player agent" : "Smart NPC",
      winner: s.winner === 0 ? "Player agent" : s.winner === 1 ? "Smart NPC" : "No result (turn cap)",
      completed: s.phase === "OVER",
      turns: s.turnsTaken, rounds: s.round,
      playerSets: s.locked[0], npcSets: s.locked[1],
      disruptions: s.breaks, overwrites: s.overwrites,
      refreshes: s.refreshes, discardPlays: s.discardPlays
    };
  } finally {
    dom.window.close();
  }
}

const totalGames = Number(process.env.GAMES || 100);
if (!Number.isInteger(totalGames) || totalGames < 1 || totalGames > 10000) {
  throw new Error("GAMES must be an integer from 1 to 10000.");
}

const results = [];
for (let i = 0; i < totalGames; i++) {
  results.push(runOne(20261201 + i, i % 2));
}

const completed = results.filter(g => g.completed);
const playerWins = completed.filter(g => g.winner === "Player agent").length;
const npcWins = completed.filter(g => g.winner === "Smart NPC").length;
const turns = completed.map(g => g.turns).sort((a,b) => a-b);
const mean = arr => arr.length ? arr.reduce((a,b) => a+b,0) / arr.length : null;
const median = arr => arr.length ? (arr.length % 2 ? arr[(arr.length-1)/2] : (arr[arr.length/2-1] + arr[arr.length/2]) / 2) : null;
const playerStarts = completed.filter(g => g.firstPlayer === "Player agent");
const npcStarts = completed.filter(g => g.firstPlayer === "Smart NPC");
const report = {
  generatedAt: new Date().toISOString(),
  gamesRequested: totalGames,
  gamesCompleted: completed.length,
  turnCapGames: totalGames - completed.length,
  playerAgentWins: playerWins,
  smartNpcWins: npcWins,
  playerAgentWinRate: completed.length ? playerWins / completed.length : null,
  firstPlayerGames: results.filter(g => g.firstPlayer === "Player agent").length,
  npcFirstGames: results.filter(g => g.firstPlayer === "Smart NPC").length,
  playerAgentStarts: { games: playerStarts.length, wins: playerStarts.filter(g => g.winner === "Player agent").length },
  npcStarts: { games: npcStarts.length, playerAgentWins: npcStarts.filter(g => g.winner === "Player agent").length },
  averageTurns: mean(turns),
  medianTurns: median(turns),
  minTurns: turns.length ? turns[0] : null,
  maxTurns: turns.length ? turns[turns.length-1] : null,
  averageDisruptions: mean(completed.map(g => g.disruptions)),
  averageOverwrites: mean(completed.map(g => g.overwrites)),
  averageRefreshes: mean(completed.map(g => g.refreshes)),
  averageDirectDiscardPlays: mean(completed.map(g => g.discardPlays)),
  methodology: "Actual game.html logic runs in jsdom. The built-in Smart NPC plays seat 1. A separate transparent rule-following heuristic test agent plays seat 0. First player alternates each game. Default rules are fixed. This measures the matchup, not a pure seat-symmetry experiment.",
  games: results
};
fs.mkdirSync(path.join(__dirname, "..", "test-results"), { recursive: true });
fs.writeFileSync(path.join(__dirname, "..", "test-results", "balance-report.json"), JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify({ ...report, games: undefined }, null, 2));
if (completed.length !== totalGames) process.exitCode = 1;
