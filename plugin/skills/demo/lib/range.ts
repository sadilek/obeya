// The colours of a demo video: limited range BT.709, tagged so (docs/design/demos.md, Decisions).
// The frames are full-range JPEGs; a video encoded from them as they came is full range and
// tagged as such, which a phone's player that ignores the tag shows with everything brighter than
// 235 of 255 as white. `assemble` encodes every video this way.

/** The filters scaling the picture to `width` × `height` in limited range BT.709, tagged so. */
export const tvRange = (width: number | string, height: number | string) =>
  `scale=${width}:${height}:out_range=tv:out_color_matrix=bt709,format=yuv420p,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709`;

/** CRF of a demo video: 30 keeps text sharp at about 2.5 MB per minute; a public one (`sharp`) gets 18. */
export const crfFor = (sharp: boolean) => (sharp ? 18 : 30);
