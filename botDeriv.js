// --- 1. Importations et Configuration ---
require("dotenv").config();
const WebSocket = require("ws");
const DerivAPIBasic = require("@deriv/deriv-api/dist/DerivAPIBasic");
const { ATR, SMA, RSI, EMA } = require("technicalindicators");

// --- PARAMÈTRES DU BOT ---
const TRADE_INTERVAL = 10000;
const SYMBOL_TO_TRADE = "R_75";
const TIMEFRAME = 60;
const INITIAL_STAKE_USD = 10;
const MULTIPLIER = 100;
const STOP_LOSS_UNITS = 50;
const TAKE_PROFIT_UNITS = 75;

const ATR_PERIOD = 14;
const MA_SHORT = 10;
const MA_LONG = 30;
const VOLATILITY_THRESHOLD = 0.05;
const EMA_PERIOD = 5;
const RSI_PERIOD = 14;
const RSI_BUY_THRESHOLD = 55;
const RSI_SELL_THRESHOLD = 45;

// --- ÉTAT DU BOT ---
let botState = {
  activePositions: new Map(),
  accountBalance: 0,
  totalTrades: 0,
  winningTrades: 0,
  totalProfit: 0,
  accountCurrency: "USD",
  initialBalance: 0,
};

// --- 2. SÉCURITÉ ET CONNEXION ---
const TOKEN = process.env.DERIV_API_TOKEN;
const ENDPOINT = "ws.derivws.com";
const APP_ID = process.env.DERIV_APP_ID || 1089;

if (!TOKEN) {
  console.error("ERREUR: Le jeton d'API (DERIV_API_TOKEN) n'est pas défini.");
  process.exit(1);
}

const ws = new WebSocket(`wss://${ENDPOINT}/websockets/v3?app_id=${APP_ID}`);
const api = new DerivAPIBasic({ connection: ws });

// --- 3. GESTION DU SOLDE ---
async function checkAccountBalance() {
  try {
    await api.authorize(TOKEN);
    const balanceResponse = await api.send({ balance: 1 });

    if (balanceResponse.error) {
      console.error("❌ Erreur solde:", balanceResponse.error.message);
      return null;
    }

    const newBalance = parseFloat(balanceResponse.balance.balance);
    if (botState.initialBalance === 0) botState.initialBalance = newBalance;

    botState.accountBalance = newBalance;
    botState.accountCurrency = balanceResponse.balance.currency || "USD";
    return { balance: newBalance, currency: botState.accountCurrency };
  } catch (error) {
    console.error("Erreur check balance:", String(error));
    return null;
  }
}

async function displayAccountStatus() {
  const balanceInfo = await checkAccountBalance();
  if (!balanceInfo) return;

  console.log("\n💳 STATUT DU COMPTE:");
  console.log("===================");
  console.log(
    `💰 Solde actuel: ${balanceInfo.balance.toFixed(2)} ${balanceInfo.currency}`
  );
  console.log(
    `🏦 Solde initial: ${botState.initialBalance.toFixed(2)} ${
      botState.accountCurrency
    }`
  );

  const netProfit = balanceInfo.balance - botState.initialBalance;
  const profitPercentage = (netProfit / botState.initialBalance) * 100;
  console.log(
    `📊 Profit net: ${netProfit.toFixed(2)} ${
      balanceInfo.currency
    } (${profitPercentage.toFixed(2)}%)`
  );
}

function hasSufficientBalance() {
  const minimumRequired = INITIAL_STAKE_USD * 1.1;
  return botState.accountBalance >= minimumRequired;
}

// --- 4. POSITIONS ---
async function closePosition(contractId) {
  try {
    const closeResponse = await api.send({ sell: contractId, price: 0 });
    if (closeResponse.error) {
      console.error("❌ Erreur fermeture:", closeResponse.error.message);
      return null;
    }

    console.log(`✅ Position fermée: ${contractId}`);
    const position = botState.activePositions.get(contractId);
    if (position) {
      const profit =
        parseFloat(closeResponse.sell.sold_for) -
        parseFloat(position.buy_price);
      botState.totalProfit += profit;
      botState.totalTrades++;
      if (profit > 0) botState.winningTrades++;
      botState.activePositions.delete(contractId);
      console.log(
        `💰 Profit réalisé: ${profit.toFixed(2)} ${botState.accountCurrency}`
      );
      await checkAccountBalance();
    }
    return closeResponse.sell;
  } catch (error) {
    console.error("Erreur fermeture position:", String(error));
    return null;
  }
}

async function checkPositionsStatus() {
  const activeIds = Array.from(botState.activePositions.keys());
  if (activeIds.length === 0) return;

  for (const contractId of activeIds) {
    try {
      const profitResponse = await api.send({
        proposal_open_contract: 1,
        contract_id: contractId,
      });

      if (profitResponse.proposal_open_contract) {
        const contract = profitResponse.proposal_open_contract;
        if (contract.is_sold === 1) {
          console.log(
            `🎯 Position ${contractId} fermée par SL/TP ou expiration.`
          );
          botState.activePositions.delete(contractId);
          await checkAccountBalance();
          continue;
        }
        const currentProfit = parseFloat(contract.profit);
        console.log(
          `📊 Position ${contractId}: Profit actuel = ${currentProfit.toFixed(
            2
          )} ${botState.accountCurrency}`
        );
      }
    } catch (error) {
      console.error(`Erreur check position ${contractId}:`, String(error));
    }
  }
}

// --- 5. ANALYSE TECHNIQUE ---
function calculateATR(highs, lows, closes) {
  if (highs.length < ATR_PERIOD) return 0;
  return ATR.calculate({
    high: highs,
    low: lows,
    close: closes,
    period: ATR_PERIOD,
  }).slice(-1)[0];
}

function analyzeMMCross(closes) {
  if (closes.length < MA_LONG) return "WAIT";
  const shortSMA = SMA.calculate({ period: MA_SHORT, values: closes }).slice(
    -1
  )[0];
  const longSMA = SMA.calculate({ period: MA_LONG, values: closes }).slice(
    -1
  )[0];
  if (shortSMA > longSMA) return "BUY";
  if (shortSMA < longSMA) return "SELL";
  return "WAIT";
}

function calculateRSI(closes) {
  if (closes.length < RSI_PERIOD) return 50;
  return RSI.calculate({ period: RSI_PERIOD, values: closes }).slice(-1)[0];
}

function calculateEMA(closes) {
  if (closes.length < EMA_PERIOD) return closes.slice(-1)[0];
  return EMA.calculate({ period: EMA_PERIOD, values: closes }).slice(-1)[0];
}

async function getAnalysisData(symbol, timeframe) {
  try {
    const history = await api.send({
      ticks_history: symbol,
      adjust_start_time: 1,
      count: 100,
      end: "latest",
      style: "candles",
      granularity: timeframe,
    });

    if (history.error) {
      console.error("❌ Erreur historique:", history.error.message);
      return { closes: [], volatility: 0 };
    }

    if (!history.candles) return { closes: [], volatility: 0 };
    const closes = history.candles.map((c) => parseFloat(c.close));
    const highs = history.candles.map((c) => parseFloat(c.high));
    const lows = history.candles.map((c) => parseFloat(c.low));
    const volatility = calculateATR(highs, lows, closes);
    return { closes, highs, lows, volatility };
  } catch (error) {
    console.error("🚨 Erreur historique:", String(error));
    return { closes: [], volatility: 0 };
  }
}

// --- 6. EXÉCUTION DU TRADE (corrigée) ---
async function executeMultiplierTrade(symbol, action) {
  if (!hasSufficientBalance()) {
    console.log(
      "❌ Solde insuffisant pour ouvrir une nouvelle position Multiplier."
    );
    return null;
  }
  if (botState.activePositions.size > 0) {
    console.log(
      "⚠️ Position déjà active. Le bot attend la fin du trade actuel."
    );
    return null;
  }

  const contractType = action === "BUY" ? "MULTUP" : "MULTDOWN";
  await api.authorize(TOKEN);

  const parameters = {
    buy: 1,
    price: INITIAL_STAKE_USD,
    parameters: {
      amount: INITIAL_STAKE_USD,
      basis: "stake",
      contract_type: contractType,
      currency: "USD",
      duration: 5,
      duration_unit: "m",
      symbol: symbol,
      multiplier: MULTIPLIER,
    },
  };

  try {
    // Étape 1 : Achat du contrat Multiplier
    const response = await api.send(parameters);
    if (response.error) {
      console.error(
        `❌ Erreur Multiplier (${symbol}):`,
        response.error.message
      );
      return null;
    }

    const contractId = response.buy.contract_id;
    console.log(`✅ Contrat Multiplier ouvert! ID: ${contractId}`);

    // Étape 2 : Ajout du Stop Loss / Take Profit
    const updateResponse = await api.send({
      contract_update: 1,
      contract_id: contractId,
      stop_loss: STOP_LOSS_UNITS,
      take_profit: TAKE_PROFIT_UNITS,
    });

    if (updateResponse.error) {
      console.error("⚠️ Erreur ajout SL/TP:", updateResponse.error.message);
    } else {
      console.log(
        `✅ SL/TP définis -> SL: ${STOP_LOSS_UNITS} | TP: ${TAKE_PROFIT_UNITS}`
      );
    }

    botState.activePositions.set(contractId, {
      symbol: symbol,
      action: action,
      buy_price: response.buy.buy_price,
      timestamp: new Date(),
    });

    await checkAccountBalance();
    return response.buy;
  } catch (error) {
    console.error(
      "🚨 Erreur critique Multiplier:",
      JSON.stringify(error, null, 2)
    );
    return null;
  }
}

// --- 7. STATISTIQUES ---
function displayStatistics() {
  console.log("\n📊 STATISTIQUES:");
  console.log("=================");
  console.log(
    `💰 Solde: ${botState.accountBalance.toFixed(2)} ${
      botState.accountCurrency
    }`
  );
  console.log(
    `📈 Profit total: ${botState.totalProfit.toFixed(2)} ${
      botState.accountCurrency
    }`
  );
  console.log(`🔢 Trades totaux: ${botState.totalTrades}`);
  if (botState.totalTrades > 0) {
    const winRate = (botState.winningTrades / botState.totalTrades) * 100;
    console.log(`🎯 Taux de réussite: ${winRate.toFixed(1)}%`);
  }
  console.log(`📋 Positions actives: ${botState.activePositions.size}`);
}

// --- 8. BOUCLE DE TRADING ---
async function tradingCycle() {
  console.log(
    `\n--- [${new Date().toLocaleTimeString(
      "fr-FR"
    )}] Cycle ${SYMBOL_TO_TRADE} ---`
  );

  try {
    await checkAccountBalance();
    await checkPositionsStatus();

    const { closes, volatility } = await getAnalysisData(
      SYMBOL_TO_TRADE,
      TIMEFRAME
    );
    if (closes.length < MA_LONG) {
      console.log("⏳ Données insuffisantes.");
      return;
    }

    const currentPrice = closes.slice(-1)[0];
    const maSignal = analyzeMMCross(closes);
    const rsiValue = calculateRSI(closes);
    const emaValue = calculateEMA(closes);

    console.log(`\n🔍 ANALYSE TECHNIQUE:`);
    console.log(`Prix actuel: ${currentPrice.toFixed(4)}`);
    console.log(`Volatilité: ${volatility.toFixed(4)}`);
    console.log(`RSI: ${rsiValue.toFixed(2)}`);
    console.log(`EMA: ${emaValue.toFixed(4)}`);
    console.log(`Signal MA: ${maSignal}`);

    let finalDecision = "WAIT";
    if (volatility >= VOLATILITY_THRESHOLD) {
      if (
        maSignal === "BUY" &&
        rsiValue > RSI_BUY_THRESHOLD &&
        currentPrice > emaValue
      ) {
        finalDecision = "BUY";
      } else if (
        maSignal === "SELL" &&
        rsiValue < RSI_SELL_THRESHOLD &&
        currentPrice < emaValue
      ) {
        finalDecision = "SELL";
      }
    }

    if (finalDecision !== "WAIT") {
      console.log(`🟢 DECISION: ${finalDecision}`);
      await executeMultiplierTrade(SYMBOL_TO_TRADE, finalDecision);
    } else {
      console.log("⚫ Aucune opportunité détectée.");
    }

    await displayAccountStatus();
    displayStatistics();
  } catch (error) {
    console.error("🚨 ERREUR DANS LE CYCLE:", String(error));
  }
}

// --- 9. DÉMARRAGE DU BOT ---
async function startDerivBot() {
  ws.on("open", async () => {
    const auth = await api.authorize(TOKEN);
    if (auth.authorize) {
      console.log(`\n✅ Connecté: ${auth.authorize.loginid}`);
      await displayAccountStatus();
      console.log(
        `🤖 Bot lancé (${SYMBOL_TO_TRADE}) toutes les ${
          TRADE_INTERVAL / 1000
        }s.`
      );
      setInterval(tradingCycle, TRADE_INTERVAL);
    } else {
      console.error(
        "❌ Échec d'authentification. Vérifie ton DERIV_API_TOKEN."
      );
      ws.close();
    }
  });

  ws.on("error", (err) => console.error("❌ Erreur WebSocket:", String(err)));
  ws.on("close", () => console.log("⏹️ WebSocket fermé."));
}

process.on("SIGINT", async () => {
  console.log("\n🛑 Arrêt du bot...");
  const contractIds = Array.from(botState.activePositions.keys());
  for (const id of contractIds) await closePosition(id);
  await displayAccountStatus();
  displayStatistics();
  ws.close();
  process.exit(0);
});

startDerivBot();
