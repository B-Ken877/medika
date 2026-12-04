package com.example.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.PhoneInTalk
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.lifecycle.compose.collectAsStateWithLifecycle
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.example.ui.SanteViewModel
import com.example.ui.theme.*
import com.example.ui.components.AnimatedButton
import kotlinx.coroutines.delay

// ─── Human agent assistance screen (issue #156) ─────────────────────────────
//
// The ONLY patient booking journey: request a REAL human Medika agent, wait
// for them, and let them run the intake, doctor selection and the Phase 1
// MonCash payment on the patient's behalf. There is no self-service
// consultation form in the app anymore — and the backend independently
// refuses patient-role consultation creation, so no client path can bypass
// this flow.
//
// Honest states only (never promise an immediate agent): none → waiting
// (queue position) → connecting → connected (agent name) → wrap-up. The
// request lives on the server: refreshes, app close/reopen, network loss and
// agent shift changes are all recovered from GET /api/assist/requests/current.
// Cancel stays available while waiting/connecting (server policy enforced);
// the callback request remains the honest alternative when nobody is free.

private val AssistGreenDark = Color(0xFF0D7A35)
private val AssistWarn = Color(0xFF92600A)
private val AssistWarnBg = Color(0xFFFDF6E3)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AgentAssistScreen(
    viewModel: SanteViewModel,
    onBack: () -> Unit
) {
    val status by viewModel.assistStatus.collectAsStateWithLifecycle()
    val busy by viewModel.assistBusy.collectAsStateWithLifecycle()
    val error by viewModel.assistError.collectAsStateWithLifecycle()
    val callback by viewModel.assistCallback.collectAsStateWithLifecycle()

    var phone by remember { mutableStateOf("") }
    var reason by remember { mutableStateOf("") }

    // On entry — and every resume — retrieve the AUTHORITATIVE existing
    // request instead of creating a duplicate (idempotent by design).
    LaunchedEffect(Unit) {
        viewModel.refreshAgentAssistStatus()
    }

    // Poll while a request is in flight: WS events cover the happy path in
    // the PWA; here polling is the convergence guarantee (8s, like the web).
    val active = status != null && status?.status in listOf("waiting", "connecting", "connected", "wrap_up")
    LaunchedEffect(active) {
        while (active) {
            delay(8_000)
            viewModel.refreshAgentAssistStatus()
        }
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Text("Pale ak yon ajan Medika", fontWeight = FontWeight.Bold, fontSize = 18.sp)
                },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Retou")
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = Color.White,
                    titleContentColor = TextPrimary
                )
            )
        },
        containerColor = SanteBackground
    ) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp)
        ) {
            Spacer(modifier = Modifier.height(4.dp))

            error?.let { msg ->
                Text(
                    text = msg,
                    color = Color(0xFFB91C1C),
                    style = MaterialTheme.typography.bodySmall,
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(Color(0xFFFEF2F2), MaterialTheme.shapes.medium)
                        .padding(12.dp)
                )
            }

            // ── Status card ─────────────────────────────────────────────
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .shadow(4.dp, MaterialTheme.shapes.medium)
                    .background(Color.White, MaterialTheme.shapes.medium)
                    .padding(20.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp)
            ) {
                when (status?.status) {
                    "waiting" -> {
                        StatusPill(text = "N ap chèche yon ajan ki dispo pou ou…", bg = AssistWarnBg, fg = AssistWarn)
                        if ((status?.position ?: 0) > 0) {
                            Text(
                                "Pozisyon ou nan keu a: ${status?.position}",
                                style = MaterialTheme.typography.bodySmall,
                                color = TextSecondary
                            )
                        }
                        Text(
                            "Yon vrè moun nan ekip Medika ap ede w jwenn doktè ki bon pou ou, epi fin peman ou — ou pa gen anyen pou w ranpli.",
                            style = MaterialTheme.typography.bodySmall,
                            color = TextSecondary
                        )
                        AnimatedButton(
                            text = if (busy) "N ap anile…" else "Anile demann lan",
                            onClick = { viewModel.cancelAgentAssistance() },
                            enabled = !busy,
                            modifier = Modifier.fillMaxWidth()
                        )
                    }
                    "connecting" -> {
                        StatusPill(text = "Yon ajan reponn — n ap konekte…", bg = Green50, fg = AssistGreenDark)
                        Text(
                            "Kite apèl la louvri — ajan an ap vin sou liy la nan yon ti moman.",
                            style = MaterialTheme.typography.bodySmall,
                            color = TextSecondary
                        )
                        AnimatedButton(
                            text = if (busy) "N ap anile…" else "Anile demann lan",
                            onClick = { viewModel.cancelAgentAssistance() },
                            enabled = !busy,
                            modifier = Modifier.fillMaxWidth()
                        )
                    }
                    "connected" -> {
                        StatusPill(text = "Ou konekte ak yon ajan Medika", bg = Green50, fg = AssistGreenDark)
                        status?.agentName?.let {
                            Text("Ajan: $it", fontWeight = FontWeight.SemiBold, color = TextPrimary)
                        }
                        Text(
                            "Ajan an ap fè entèvyou a, chwazi doktè ki bon pou ou, epi gide peman MonCash la avèk ou. OU MENM sèlman antre kòd MonCash ou sou telefòn ou — pa pataje l ak pèsonn.",
                            style = MaterialTheme.typography.bodySmall,
                            color = TextSecondary
                        )
                    }
                    "wrap_up" -> {
                        StatusPill(text = "N ap ranje dosye a — mèsi!", bg = Green50, fg = AssistGreenDark)
                    }
                    else -> {
                        Text(
                            "Yon ajan Medika ap pran infòmasyon ou, n ap chèche doktè ki koresponn ak bezwen ou, n ap gide w nan peman MonCash la.",
                            style = MaterialTheme.typography.bodySmall,
                            color = TextSecondary
                        )
                        AnimatedButton(
                            text = if (busy) "N ap voye…" else "Mande yon ajan kounye a",
                            onClick = { viewModel.requestAgentAssistance() },
                            enabled = !busy,
                            modifier = Modifier.fillMaxWidth()
                        )
                    }
                }
            }

            // ── Callback — the honest alternative when nobody is free ────
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .shadow(4.dp, MaterialTheme.shapes.medium)
                    .background(Color.White, MaterialTheme.shapes.medium)
                    .padding(20.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                Text("Mande yon callback", fontWeight = FontWeight.SemiBold, color = TextPrimary)
                val cbStatus = callback?.get("status") as? String
                val cbPhone = callback?.get("phoneNumber") as? String
                if (cbStatus != null && cbStatus != "none" && cbStatus !in listOf("completed", "cancelled", "failed")) {
                    Text("Callback aktif: ${cbPhone ?: ""}", style = MaterialTheme.typography.bodySmall)
                    Text(
                        "Estati: $cbStatus · Yon ajan prale rele w nan aplikasyon an.",
                        style = MaterialTheme.typography.bodySmall,
                        color = TextSecondary
                    )
                } else {
                    Text(
                        "Pèsonn pa dispo kounye a? Yon ajan prale rele w — apèl la rive nan aplikasyon an.",
                        style = MaterialTheme.typography.bodySmall,
                        color = TextSecondary
                    )
                    OutlinedTextField(
                        value = phone,
                        onValueChange = { phone = it },
                        label = { Text("Nimewo pou n rele w") },
                        placeholder = { Text("+509 …") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth()
                    )
                    OutlinedTextField(
                        value = reason,
                        onValueChange = { reason = it },
                        label = { Text("Kisa ou bezwen? (opsyonèl)") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth()
                    )
                    AnimatedButton(
                        text = if (busy) "N ap voye…" else "Mande callback",
                        onClick = { viewModel.requestAgentCallback(phone.trim(), reason.trim().ifEmpty { null }) },
                        enabled = !busy && phone.trim().length >= 5,
                        modifier = Modifier.fillMaxWidth()
                    )
                }
            }

            Spacer(modifier = Modifier.height(16.dp))
        }
    }
}

@Composable
private fun StatusPill(text: String, bg: Color, fg: Color) {
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .background(bg, MaterialTheme.shapes.medium)
            .padding(12.dp)
    ) {
        Text(
            text = text,
            color = fg,
            fontWeight = FontWeight.SemiBold,
            style = MaterialTheme.typography.bodyMedium,
            textAlign = TextAlign.Center,
            modifier = Modifier.fillMaxWidth()
        )
    }
}
