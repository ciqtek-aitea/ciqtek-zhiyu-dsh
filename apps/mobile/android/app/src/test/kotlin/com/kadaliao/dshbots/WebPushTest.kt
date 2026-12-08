package com.kadaliao.dshbots

import java.util.Base64
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class WebPushTest {
    private fun b64(s: String): ByteArray = Base64.getUrlDecoder().decode(s)

    private val keys = WebPush.Keys(
        "c1",
        b64("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94"),
        b64("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"),
        b64("BTBZMqHH6r4Tts7J_aSIgg"),
    )
    private val body = b64(
        "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    )

    @Test
    fun decryptsRfc8291Example() {
        assertEquals("When I grow up, I want to be a watermelon", String(WebPush.decrypt(body, keys)))
    }

    @Test
    fun refusesWhatIsNotForIt() {
        val other = keys.copy(auth = ByteArray(16))
        assertThrows(WebPush.Failure::class.java) { WebPush.decrypt(body, other) }
        assertThrows(WebPush.Failure::class.java) { WebPush.decrypt(body.copyOf(50), keys) }
    }
}
