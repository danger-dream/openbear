package windesk

// BT.709 studio range, fixed point with 16 fractional bits. Desktop RGB is full range.
func luma709(r, g, b int) byte {
	return byte(16 + ((11966*r + 40254*g + 4064*b + 32768) >> 16))
}

func chroma709(r, g, b int) (byte, byte) {
	u := 128 + ((-6596*r - 22188*g + 28784*b + 32768) >> 16)
	v := 128 + ((28784*r - 26145*g - 2639*b + 32768) >> 16)
	return byte(u), byte(v)
}

// Each NV12 chroma sample represents the same four pixels as its 2x2 luma block.
func bgraToNV12(bgra []byte, srcW, srcH, srcStride int, nv12 []byte, dstW, dstH int) {
	yPlane := nv12[:dstW*dstH]
	uvPlane := nv12[dstW*dstH:]
	var xMap []int
	if dstW != srcW {
		xMap = make([]int, dstW)
		for x := range xMap {
			xMap[x] = (x * srcW / dstW) * 4
		}
	}
	for y := 0; y < dstH; y += 2 {
		top := bgra[(y*srcH/dstH)*srcStride:]
		bottom := bgra[((y+1)*srcH/dstH)*srcStride:]
		y0, y1 := yPlane[y*dstW:], yPlane[(y+1)*dstW:]
		uv := uvPlane[(y/2)*dstW:]
		for x := 0; x < dstW; x += 2 {
			i, j := x*4, (x+1)*4
			if xMap != nil {
				i, j = xMap[x], xMap[x+1]
			}
			r0, g0, b0 := int(top[i+2]), int(top[i+1]), int(top[i])
			r1, g1, b1 := int(top[j+2]), int(top[j+1]), int(top[j])
			r2, g2, b2 := int(bottom[i+2]), int(bottom[i+1]), int(bottom[i])
			r3, g3, b3 := int(bottom[j+2]), int(bottom[j+1]), int(bottom[j])
			y0[x], y0[x+1] = luma709(r0, g0, b0), luma709(r1, g1, b1)
			y1[x], y1[x+1] = luma709(r2, g2, b2), luma709(r3, g3, b3)
			uv[x], uv[x+1] = chroma709((r0+r1+r2+r3+2)/4, (g0+g1+g2+g3+2)/4, (b0+b1+b2+b3+2)/4)
		}
	}
}
