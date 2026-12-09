package com.example.ui.screens

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.MicOff
import androidx.compose.material.icons.filled.CallEnd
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.example.ui.SanteViewModel
import com.example.ui.theme.*
import com.example.ui.components.AnimatedButton
import kotlinx.coroutines.delay

// ─── Direct in-app agent call screen ────────────────────────────────────────
//
// The patient entry into the HUMAN assistance contact center — as a CALL.
// Arriving here IS the request (server-idempotent: refreshes, app
// close/reopen and network loss recover the SAME session from
// GET /api/assist/requests/current). The screen shows the live call states
// honestly: waiting (queue position) → connecting → connected (agent name,
// mic/end/duration controls) → wrap-up. Audio joins AUTOMATICALLY when the
// agent accepts (one token per session — ViewModel-guarded), subject to the
// RECORD_AUDIO runtime permission, which is requested exactly at call entry;
// a denial is explained with the smallest recovery path — never a callback
// form or a second request.
//
// Callback remains a SECONDARY fallback only (collapsed disclosure while
// waiting) — it is never the default experience and never a prerequisite for
// the live queue. Backend callback management is untouched.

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
    val callStage by viewModel.assistCallStage.collectAsStateWithLifecycle()
    val callSeconds by viewModel.assistCallSeconds.collectAsStateWithLifecycle()
    val micOn by viewModel.assistMicOn.collectAsStateWithLifecycle()
    val needsMicPermission by viewModel.assistNeedsMicPermission.collectAsStateWithLifecycle()

    var cbExpanded by remember { mutableStateOf(false) }
    var reason by remember { mutableStateOf("") }
    var phone by remember { mutableStateOf("") }
    val context = LocalContext.current

    // RECORD_AUDIO at call entry (first-login bootstrap may already have it).
    val micLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted -> viewModel.onAssistMicPermissionsResult(granted) }
    LaunchedEffect(needsMicPermission) {
        if (needsMicPermission) micLauncher.launch(android.Manifest.permission.RECORD_AUDIO)
    }

    // On entry — arriving IS the request (server-idempotent create-or-
    // retrieve; also recovers an in-flight session after reopen/refresh).
    LaunchedEffect(Unit) {
        viewModel.requestAgentAssistance()
        viewModel.refreshAgentAssistStatus()
    }

    // Poll while a request is in flight (8s, like the web) — the convergence
    // guarantee; auto-join of the audio room happens inside the refresh.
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

            // ── The call experience ─────────────────────────────────────
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .shadow(4.dp, MaterialTheme.shapes.medium)
                    .background(Color.White, MaterialTheme.shapes.medium)
                    .padding(20.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
                horizontalAlignment = Alignment.CenterHorizontally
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
                            "Ou nan keu a — ou pa bezwen antre anyen. Yon vrè moun Medika ap reponn.",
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
                        StatusPill(text = "Yon ajan reponn — n ap konekte odyo a…", bg = Green50, fg = AssistGreenDark)
                        Text(
                            "Kite ekran an louvri — odyo a ap konekte tout sèl.",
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
                        StatusPill(text = "Ou konekte — apèl la an kous", bg = Green50, fg = AssistGreenDark)
                        status?.agentName?.let {
                            Text("Ajan: $it", fontWeight = FontWeight.SemiBold, color = TextPrimary)
                        }

                        when (callStage) {
                            "connecting" -> Text(
                                "N ap konekte odyo a…",
                                style = MaterialTheme.typography.bodySmall,
                                color = TextSecondary
                            )
                            "permission" -> Text(
                                "Mikro pa otorize — ouve paramèt aplikasyon an → Pèmisyon → Mikro → pèmèt pou Medika, apre sa eseye ankò.",
                                style = MaterialTheme.typography.bodySmall,
                                color = AssistWarn
                            )
                            "failed" -> AnimatedButton(
                                text = "Rekonekte odyo a",
                                onClick = { viewModel.retryAssistCall() },
                                enabled = !busy,
                                modifier = Modifier.fillMaxWidth()
                            )
                            else -> {
                                // live — call controls: mic, duration, end
                                Text(
                                    "%d:%02d".format(callSeconds / 60, callSeconds % 60),
                                    fontSize = 32.sp,
                                    fontWeight = FontWeight.Bold,
                                    color = TextPrimary
                                )
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceEvenly,
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    // Mic on/off
                                    Column(horizontalAlignment = Alignment.CenterHorizontally) {
                                        IconButton(
                                            onClick = { viewModel.toggleAssistMic() },
                                            modifier = Modifier
                                                .background(if (micOn) Green50 else Color(0xFFFEF2F2), CircleShape)
                                                .size(56.dp)
                                        ) {
                                            Icon(
                                                if (micOn) Icons.Filled.Mic else Icons.Filled.MicOff,
                                                contentDescription = if (micOn) "Fèmi mikro" else "Louvri mikro",
                                                tint = if (micOn) AssistGreenDark else Color(0xFFB91C1C)
                                            )
                                        }
                                        Text(if (micOn) "Mikro louvri" else "Mikro fèmen", fontSize = 11.sp, color = TextSecondary)
                                    }
                                    // End call
                                    Column(horizontalAlignment = Alignment.CenterHorizontally) {
                                        IconButton(
                                            onClick = { viewModel.endAssistCall() },
                                            modifier = Modifier
                                                .background(Color(0xFFDC2626), CircleShape)
                                                .size(56.dp)
                                        ) {
                                            Icon(Icons.Filled.CallEnd, contentDescription = "Finis apèl la", tint = Color.White)
                                        }
                                        Text("Finis apèl la", fontSize = 11.sp, color = TextSecondary)
                                    }
                                }
                                Text(
                                    "Ajan an ap fè entèvyou a, chwazi doktè ki bon pou ou, epi gide peman MonCash la avèk ou. OU MENM sèlman antre kòd MonCash ou sou telefòn ou — pa pataje l ak pèsonn.",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = TextSecondary
                                )
                            }
                        }
                    }
                    "wrap_up" -> {
                        StatusPill(text = "Apèl la fin — n ap ranje dosye a — mèsi!", bg = Green50, fg = AssistGreenDark)
                        // Wrap-up recovery: a fresh consultation starts a NEW
                        // session — the backend completes the ended one and
                        // never resurrects it (same as re-entering the screen).
                        AnimatedButton(
                            text = if (busy) "N ap prepare apèl la…" else "Kòmanse yon nouvo konsiltasyon",
                            onClick = {
                                viewModel.requestAgentAssistance()
                                viewModel.refreshAgentAssistStatus()
                            },
                            enabled = !busy,
                            modifier = Modifier.fillMaxWidth()
                        )
                    }
                    else -> {
                        // none — the request is being created on entry; show
                        // the queue connection instead of a manual button.
                        StatusPill(text = "N ap konekte w nan keu asistans lan…", bg = AssistWarnBg, fg = AssistWarn)
                        Text(
                            "Yon ajan Medika ap pran infòmasyon ou, n ap chèche doktè ki koresponn ak bezwen ou, n ap gide w nan peman MonCash la.",
                            style = MaterialTheme.typography.bodySmall,
                            color = TextSecondary
                        )
                    }
                }
            }

            // ── Callback — SECONDARY fallback only, collapsed, never the
            //    default experience and never a queue prerequisite ─────────
            val cbStatus = callback?.get("status") as? String
            val cbPhone = callback?.get("phoneNumber") as? String
            val liveCb = cbStatus != null && cbStatus != "none" && cbStatus !in listOf("completed", "cancelled", "failed")
            if (status?.status in listOf("waiting", "connecting") && !liveCb) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .shadow(4.dp, MaterialTheme.shapes.medium)
                        .background(Color.White, MaterialTheme.shapes.medium)
                        .padding(20.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    Text(
                        if (cbExpanded) "Mande yon callback" else "Pèsonn pa dispo? Ou ka mande yon callback",
                        fontWeight = FontWeight.SemiBold,
                        color = TextPrimary
                    )
                    if (!cbExpanded) {
                        Text(
                            "Nan atann — yon ajan ap reponn nan keu a. Si ou pito yon ajan rele w, louvri opsyon sa a.",
                            style = MaterialTheme.typography.bodySmall,
                            color = TextSecondary
                        )
                        AnimatedButton(
                            text = "Mande yon callback olye",
                            onClick = { cbExpanded = true },
                            enabled = !busy,
                            modifier = Modifier.fillMaxWidth()
                        )
                    } else {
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
                            onClick = {
                                viewModel.requestAgentCallback(phone.trim(), reason.trim().ifEmpty { null })
                                cbExpanded = false
                            },
                            enabled = !busy && phone.trim().length >= 5,
                            modifier = Modifier.fillMaxWidth()
                        )
                    }
                }
            } else if (liveCb) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .shadow(4.dp, MaterialTheme.shapes.medium)
                        .background(Color.White, MaterialTheme.shapes.medium)
                        .padding(20.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    Text("Callback aktif: ${cbPhone ?: ""}", fontWeight = FontWeight.SemiBold, color = TextPrimary)
                    Text(
                        "Estati: $cbStatus · Yon ajan prale rele w nan aplikasyon an.",
                        style = MaterialTheme.typography.bodySmall,
                        color = TextSecondary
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
