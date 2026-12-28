<template>
  <img
    class="bear-logo"
    src="/assets/brand/openbear-2eaaca574a27.png"
    width="512"
    height="512"
    alt="OpenBear"
    draggable="false"
  />
</template>

<style scoped>
.bear-logo {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
  border-radius: 22%;
}
/* The pale horns sit above the much heavier face. Align the artwork,
   not the transparent square, when sharing a row with text. */
.bear-logo-inline {
  position: relative;
  top: -11.5%;
  top: round(nearest, -11.5%, 1px);
}
</style>
